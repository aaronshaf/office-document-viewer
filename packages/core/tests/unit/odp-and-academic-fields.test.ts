import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  collectIRViolations,
  computeDocumentIntegrity,
  detectPackageKind,
  parseDocument,
  parseFieldInstruction,
  readArchive,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type MathNode,
  type ParagraphBlock,
  type PresentationIR,
} from '../../src/index.js';

const ACADEMIC_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

// 1x1 transparent PNG.
const PNG_1X1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

// ---------------------------------------------------------------------------
// ODP helpers
// ---------------------------------------------------------------------------

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
].join(' ');

const STYLES_XML = `<?xml version="1.0"?><office:document-styles ${ODF_NS}>
<office:automatic-styles>
  <style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm" style:print-orientation="landscape"/></style:page-layout>
</office:automatic-styles>
<office:master-styles>
  <style:master-page style:name="Default" style:page-layout-name="PM1" draw:style-name="MasterBg"/>
</office:master-styles>
<office:styles>
  <style:style style:name="MasterBg" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#eeeeee"/></style:style>
</office:styles>
</office:document-styles>`;

const FORMULA_XML = `<?xml version="1.0"?><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m c^2</annotation></semantics></math>`;

const CONTENT_XML = `<?xml version="1.0"?><office:document-content ${ODF_NS}>
<office:automatic-styles>
  <style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#1a2b3c"/></style:style>
  <style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-size="32pt"/></style:style>
  <style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
  <style:style style:name="T2" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
</office:automatic-styles>
<office:body><office:presentation>
  <draw:page draw:name="page1" draw:style-name="dp1" draw:master-page-name="Default">
    <draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm">
      <draw:text-box><text:p text:style-name="P1">Quarterly <text:span text:style-name="T1">Review</text:span></text:p></draw:text-box>
    </draw:frame>
    <draw:frame presentation:class="outline" svg:x="2cm" svg:y="5cm" svg:width="24cm" svg:height="8cm">
      <draw:text-box>
        <text:list>
          <text:list-item><text:p>Revenue <text:span text:style-name="T2">grew</text:span> 12%</text:p></text:list-item>
          <text:list-item><text:p>Visit <text:a xlink:href="https://example.com/q3">the report</text:a></text:p></text:list-item>
        </text:list>
      </draw:text-box>
    </draw:frame>
    <draw:frame svg:x="20cm" svg:y="10cm" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="Pictures/logo.png"/><svg:desc>Company logo</svg:desc></draw:frame>
    <presentation:notes>
      <draw:frame presentation:class="page" svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="6cm"><draw:page-thumbnail draw:page-number="1"/></draw:frame>
      <draw:frame presentation:class="notes" svg:x="1cm" svg:y="8cm" svg:width="10cm" svg:height="8cm">
        <draw:text-box><text:p>Mention the Q3 beat.</text:p><text:p>Pause for questions.</text:p></draw:text-box>
      </draw:frame>
    </presentation:notes>
  </draw:page>
  <draw:page draw:name="page2" draw:master-page-name="Default">
    <draw:frame svg:x="2cm" svg:y="2cm" svg:width="10cm" svg:height="4cm">
      <table:table table:name="T">
        <table:table-column table:number-columns-repeated="2"/>
        <table:table-row>
          <table:table-cell><text:p>Region</text:p></table:table-cell>
          <table:table-cell><text:p>Sales</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>EMEA</text:p></table:table-cell>
          <table:table-cell><text:p>42</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </draw:frame>
    <draw:frame svg:x="14cm" svg:y="2cm" svg:width="6cm" svg:height="2cm">
      <draw:object xlink:href="./Object 1"/>
    </draw:frame>
    <presentation:notes>
      <draw:frame presentation:class="notes"><draw:text-box><text:p>Second slide notes.</text:p></draw:text-box></draw:frame>
    </presentation:notes>
  </draw:page>
</office:presentation></office:body></office:document-content>`;

const META_XML = `<?xml version="1.0"?><office:document-meta ${ODF_NS}><office:meta><dc:title>Q3 Deck</dc:title><dc:creator>Ada</dc:creator></office:meta></office:document-meta>`;

function makeOdp(overrides: Record<string, Uint8Array> = {}, mime = 'application/vnd.oasis.opendocument.presentation'): Uint8Array {
  return zipSync({
    mimetype: strToU8(mime),
    'content.xml': strToU8(CONTENT_XML),
    'styles.xml': strToU8(STYLES_XML),
    'meta.xml': strToU8(META_XML),
    'Pictures/logo.png': PNG_1X1,
    'Object 1/content.xml': strToU8(FORMULA_XML),
    ...overrides,
  });
}

function presentation(bytes: Uint8Array): PresentationIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'presentation') throw new Error('expected presentation');
  return doc;
}

function inlines(nodes: readonly InlineNode[]): InlineNode[] {
  return nodes.flatMap((n) => (n.kind === 'hyperlink' ? [n, ...inlines(n.children)] : [n]));
}

function paragraphsOf(blocks: readonly BlockNode[]): ParagraphBlock[] {
  return blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

function textOf(blocks: readonly BlockNode[]): string {
  return paragraphsOf(blocks)
    .map((p) => inlines(p.children).map((n) => (n.kind === 'text' ? n.text : '')).join(''))
    .join('\n');
}

// ---------------------------------------------------------------------------
// ODP
// ---------------------------------------------------------------------------

describe('OpenDocument Presentation (.odp)', () => {
  it('detects odp by mimetype and by <office:presentation> in content.xml', () => {
    expect(detectPackageKind(readArchive(makeOdp()))).toBe('odp');
    // No/unknown mimetype: falls back to the content.xml root element.
    expect(detectPackageKind(readArchive(makeOdp({ mimetype: strToU8('application/octet-stream') }, 'application/octet-stream')))).toBe('odp');
    // An .odt stays 'odf'.
    const odt = zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.text'),
      'content.xml': strToU8(`<?xml version="1.0"?><office:document-content ${ODF_NS}><office:body><office:text/></office:body></office:document-content>`),
    });
    expect(detectPackageKind(readArchive(odt))).toBe('odf');
  });

  it('parses a multi-slide deck into a verified PresentationIR', () => {
    const doc = presentation(makeOdp());
    expect(doc.format).toBe('odp');
    expect(doc.slides).toHaveLength(2);
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.metadata.title).toBe('Q3 Deck');
    expect(doc.metadata.author).toBe('Ada');

    const report = computeDocumentIntegrity(doc);
    expect(report.grade).toBe('verified');
    expect(report.counts.slides).toBe(2);
    expect(report.counts.figures).toBeGreaterThanOrEqual(1);
    expect(report.counts.tables).toBeGreaterThanOrEqual(1);
    expect(report.counts.equations).toBeGreaterThanOrEqual(1);
  });

  it('reads slide size from the master page layout and defaults to 16:9', () => {
    const doc = presentation(makeOdp());
    expect(doc.slideWidthPt).toBeCloseTo(793.7, 0); // 28cm
    expect(doc.slideHeightPt).toBeCloseTo(446.4, 0); // 15.75cm

    const bare = presentation(makeOdp({ 'styles.xml': strToU8(`<?xml version="1.0"?><office:document-styles ${ODF_NS}/>`) }));
    expect([bare.slideWidthPt, bare.slideHeightPt]).toEqual([720, 405]);
  });

  it('extracts titles, backgrounds and element geometry', () => {
    const doc = presentation(makeOdp());
    const [s1, s2] = doc.slides;
    expect(s1?.index).toBe(0);
    expect(s1?.title).toBe('Quarterly Review');
    expect(s1?.backgroundColor).toBe('#1a2b3c'); // slide's own drawing-page style
    expect(s2?.index).toBe(1);
    expect(s2?.title).toBe('page2'); // no title frame: draw:name
    expect(s2?.backgroundColor).toBe('#eeeeee'); // inherited from the master page

    const title = s1?.elements[0];
    expect(title?.xPt).toBeCloseTo(56.69, 1);
    expect(title?.yPt).toBeCloseTo(28.35, 1);
    expect(title?.widthPt).toBeCloseTo(680.3, 0);
    expect(title?.zIndex).toBe(0);
    expect(s1?.elements.map((e) => e.content.type)).toEqual(['text', 'text', 'image']);
    expect(new Set(doc.slides.flatMap((s) => s.elements.map((e) => e.id))).size).toBe(5);
  });

  it('parses bullets, inline formatting and links in text boxes', () => {
    const doc = presentation(makeOdp());
    const titleEl = doc.slides[0]?.elements[0]?.content;
    if (titleEl?.type !== 'text') throw new Error('expected text');
    const runs = inlines(paragraphsOf(titleEl.blocks)[0]?.children ?? []).filter((n) => n.kind === 'text');
    expect(runs.some((r) => r.kind === 'text' && r.text === 'Review' && r.style.bold === true)).toBe(true);
    expect(runs.some((r) => r.kind === 'text' && r.style.fontSizePt === 32)).toBe(true);

    const bodyEl = doc.slides[0]?.elements[1]?.content;
    if (bodyEl?.type !== 'text') throw new Error('expected text');
    const bullets = paragraphsOf(bodyEl.blocks);
    expect(bullets).toHaveLength(2);
    expect(bullets.every((p) => p.list !== undefined)).toBe(true);
    const all = bullets.flatMap((p) => inlines(p.children));
    expect(all.some((n) => n.kind === 'text' && n.text === 'grew' && n.style.italic === true)).toBe(true);
    expect(all.some((n) => n.kind === 'hyperlink' && n.href === 'https://example.com/q3' && n.external)).toBe(true);
  });

  it('extracts picture assets, tables and embedded MathML', () => {
    const doc = presentation(makeOdp());
    const img = doc.slides[0]?.elements[2]?.content;
    if (img?.type !== 'image') throw new Error('expected image');
    expect(doc.assets[img.image.assetId]?.mimeType).toBe('image/png');
    expect(img.image.alt).toBe('Company logo');

    const tableEl = doc.slides[1]?.elements[0]?.content;
    if (tableEl?.type !== 'table') throw new Error('expected table');
    expect(tableEl.table.rows).toHaveLength(2);
    expect(textOf(tableEl.table.rows[1]?.cells[0]?.blocks ?? [])).toBe('EMEA');

    const mathEl = doc.slides[1]?.elements[1]?.content;
    if (mathEl?.type !== 'text') throw new Error('expected text wrapping math');
    const math = inlines(paragraphsOf(mathEl.blocks)[0]?.children ?? []).find((n): n is MathNode => n.kind === 'math');
    expect(math).toBeDefined();
    expect(math?.mathml).toContain('<msup>');
  });

  it('fills speaker notes and skips the slide thumbnail frame', () => {
    const doc = presentation(makeOdp());
    expect(textOf(doc.slides[0]?.speakerNotes ?? [])).toBe('Mention the Q3 beat.\nPause for questions.');
    expect(textOf(doc.slides[1]?.speakerNotes ?? [])).toBe('Second slide notes.');
  });

  it('rejects non-presentation ODF and tolerates hostile links/missing media', () => {
    const odt = zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.text'),
      'content.xml': strToU8(`<?xml version="1.0"?><office:document-content ${ODF_NS}><office:body><office:text/></office:body></office:document-content>`),
    });
    // parseDocument routes by kind, so the odt parses as text...
    expect(parseDocument(odt).format).toBe('odt');

    const hostile = CONTENT_XML.replace('https://example.com/q3', 'javascript:alert(1)').replace('Pictures/logo.png', 'Pictures/missing.png');
    const doc = presentation(makeOdp({ 'content.xml': strToU8(hostile) }));
    expect(collectIRViolations(doc)).toEqual([]);
    const all = doc.slides.flatMap((s) => s.elements).flatMap((e) => (e.content.type === 'text' ? paragraphsOf(e.content.blocks) : []));
    expect(all.flatMap((p) => inlines(p.children)).some((n) => n.kind === 'hyperlink')).toBe(false);
    expect(doc.slides[0]?.elements.map((e) => e.content.type)).toEqual(['text', 'text']); // missing picture dropped
    expect(computeDocumentIntegrity(doc).grade).toBe('advisory');
  });
});

// ---------------------------------------------------------------------------
// DOCX helpers
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

function makeDocx(body: string, opts: { background?: string; sectPrExtra?: string } = {}): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}">
  ${opts.background ?? ''}
  <w:body>
    ${body}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
      ${opts.sectPrExtra ?? ''}
    </w:sectPr>
  </w:body>
</w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(`<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"/>`),
  });
}

function flow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow');
  return doc;
}

const run = (t: string): string => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;
const fieldXml = (instr: string, resultXml: string): string =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${resultXml}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
const complexField = (instr: string, result: string): string => fieldXml(instr, run(result));

function bodyInlines(doc: FlowDocumentIR): InlineNode[] {
  return doc.sections.flatMap((s) => paragraphsOf(s.blocks)).flatMap((p) => inlines(p.children));
}

/** Top-level inline nodes only (links keep their children nested). */
function topInlines(doc: FlowDocumentIR): InlineNode[] {
  return doc.sections.flatMap((s) => paragraphsOf(s.blocks)).flatMap((p) => p.children);
}

function plain(nodes: readonly InlineNode[]): string {
  return nodes.map((n) => (n.kind === 'text' ? n.text : n.kind === 'hyperlink' ? plain(n.children) : n.kind === 'field' ? n.fallbackText : '')).join('');
}

describe('academic cross-reference fields', () => {
  it('classifies REF / PAGEREF / NOTEREF / HYPERLINK \\l instructions', () => {
    expect(parseFieldInstruction(' REF _Ref123 \\h ')).toMatchObject({ kind: 'xref', href: '#_Ref123' });
    expect(parseFieldInstruction('PAGEREF _Toc9 \\h')).toMatchObject({ kind: 'xref', href: '#_Toc9' });
    expect(parseFieldInstruction('NOTEREF fn1 \\f')).toMatchObject({ kind: 'xref', href: '#fn1' });
    expect(parseFieldInstruction('REF "my mark" \\* MERGEFORMAT')).toMatchObject({ kind: 'xref', href: '#my mark' });
    expect(parseFieldInstruction('REF')).toMatchObject({ kind: 'other' });
    expect(parseFieldInstruction('HYPERLINK \\l "sec2"')).toMatchObject({ kind: 'hyperlink', href: '#sec2' });
  });

  it('turns complex REF and PAGEREF fields into internal hyperlinks', () => {
    const body = `<w:p><w:bookmarkStart w:id="1" w:name="sec2"/>${run('Intro')}<w:bookmarkEnd w:id="1"/></w:p>
      <w:p>${run('See ')}${complexField('REF sec2 \\h', 'Section 2.1')}${run(' on page ')}${complexField('PAGEREF sec2 \\h', '7')}${run('.')}</w:p>`;
    const doc = flow(makeDocx(body));
    const links = bodyInlines(doc).filter((n) => n.kind === 'hyperlink');
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ href: '#sec2', external: false });
    expect(plain(links[0] === undefined ? [] : [links[0]])).toBe('Section 2.1');
    expect(plain(links[1] === undefined ? [] : [links[1]])).toBe('7');
    expect(plain(topInlines(doc))).toBe('IntroSee Section 2.1 on page 7.');
    expect(collectIRViolations(doc)).toEqual([]);
  });

  it('handles fldSimple REF/NOTEREF and HYPERLINK \\l', () => {
    const body = `<w:p>
      <w:fldSimple w:instr=" REF tbl3 \\h ">${run('Table 3')}</w:fldSimple>
      <w:fldSimple w:instr=" NOTEREF fn1 ">${run('2')}</w:fldSimple>
      <w:fldSimple w:instr=' HYPERLINK \\l "tbl3" '>${run('jump')}</w:fldSimple>
      ${complexField('HYPERLINK \\l "sec2"', 'go to section 2')}
    </w:p>`;
    const links = bodyInlines(flow(makeDocx(body))).filter((n) => n.kind === 'hyperlink');
    expect(links.map((l) => (l.kind === 'hyperlink' ? l.href : ''))).toEqual(['#tbl3', '#fn1', '#tbl3', '#sec2']);
    expect(links.every((l) => l.kind === 'hyperlink' && !l.external)).toBe(true);
  });

  it('does not nest links: a PAGEREF inside a TOC hyperlink stays plain content', () => {
    const body = `<w:p>
      <w:hyperlink w:anchor="_Toc1">${run('Chapter 1')}${complexField('PAGEREF _Toc1 \\h', '3')}</w:hyperlink>
      ${fieldXml('HYPERLINK \\l "_Toc2"', run('Chapter 2 ') + complexField('PAGEREF _Toc2 \\h', '9'))}
    </w:p>`;
    const links = bodyInlines(flow(makeDocx(body))).filter((n) => n.kind === 'hyperlink');
    expect(links).toHaveLength(2);
    for (const l of links) {
      if (l.kind === 'hyperlink') expect(l.children.some((c) => c.kind === 'hyperlink')).toBe(false);
    }
    expect(links.map((l) => plain([l]))).toEqual(['Chapter 13', 'Chapter 2 9']);
  });

  it('does not link unsafe or empty REF targets, and keeps the visible text', () => {
    const body = `<w:p>${complexField('REF', 'no target')}${complexField('REF  \\h', 'switch only')}</w:p>`;
    const inl = bodyInlines(flow(makeDocx(body)));
    expect(inl.some((n) => n.kind === 'hyperlink')).toBe(false);
    expect(plain(inl)).toBe('no targetswitch only');
  });

  it('preserves visible citation, bibliography and sequence field text', () => {
    const body = `<w:p>
      ${complexField('CITATION Smith2020 \\l 1033', '(Smith, 2020)')}
      ${complexField('SEQ Figure \\* ARABIC', '4')}
      ${complexField('ADDIN ZOTERO_ITEM CSL_CITATION {"citationItems":[]}', '[12]')}
      ${complexField('ADDIN CSL_CITATION {"x":1}', '(Doe 2019)')}
      ${complexField('BIBLIOGRAPHY \\l 1033', 'Smith, J. (2020). A Paper.')}
    </w:p>`;
    const text = plain(bodyInlines(flow(makeDocx(body)))).replace(/\s+/g, ' ');
    for (const expected of ['(Smith, 2020)', '4', '[12]', '(Doe 2019)', 'Smith, J. (2020). A Paper.']) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('CITATION');
    expect(text).not.toContain('csl');
  });

  it('links the REF fields in the real pandoc-cross-reference corpus document', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, 'pandoc-cross-reference.docx'))));
    if (doc.kind !== 'flow') throw new Error('expected flow');
    const inl = bodyInlines(doc);
    const internal = inl.filter((n) => n.kind === 'hyperlink' && !n.external && n.href === '#_Ref214226214');
    expect(internal.length).toBeGreaterThanOrEqual(1);
    expect(inl.some((n) => n.kind === 'bookmark' && n.name === '_Ref214226214')).toBe(true);
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
  });
});

// ---------------------------------------------------------------------------
// Page borders and background
// ---------------------------------------------------------------------------

describe('DOCX page borders and background', () => {
  const borders = `<w:pgBorders w:offsetFrom="page">
    <w:top w:val="single" w:sz="12" w:space="24" w:color="FF0000"/>
    <w:left w:val="double" w:sz="8" w:space="24" w:color="00FF00"/>
    <w:bottom w:val="dashed" w:sz="4" w:space="24" w:color="auto"/>
    <w:right w:val="nil"/>
  </w:pgBorders>`;

  it('parses w:pgBorders into PageSetup.pageBorders', () => {
    const doc = flow(makeDocx('<w:p>' + run('x') + '</w:p>', { sectPrExtra: borders }));
    const pb = doc.sections[0]?.pageSetup.pageBorders;
    expect(pb?.top).toEqual({ style: 'single', widthPt: 1.5, color: '#ff0000', spacePt: 24 }); // §17.3.1.2 `w:space` is kept as spacePt
    expect(pb?.left).toEqual({ style: 'double', widthPt: 1, color: '#00ff00', spacePt: 24 });
    expect(pb?.bottom).toMatchObject({ style: 'dashed', widthPt: 0.5 });
    expect(pb?.bottom?.color).toBeUndefined();
    expect(pb?.right).toBeUndefined(); // nil edge dropped
    expect(doc.sections[0]?.pageSetup.backgroundColor).toBeUndefined();
  });

  it('parses w:document/w:background onto every section', () => {
    const body = `<w:p>${run('a')}<w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p><w:p>${run('b')}</w:p>`;
    const doc = flow(makeDocx(body, { background: '<w:background w:color="FFF2CC"/>' }));
    expect(doc.sections.length).toBeGreaterThanOrEqual(2);
    for (const s of doc.sections) expect(s.pageSetup.backgroundColor).toBe('#fff2cc');
  });

  it('ignores auto and invalid backgrounds and borders-less sections', () => {
    for (const bg of ['<w:background w:color="auto"/>', '<w:background w:color="javascript:x"/>', '<w:background/>']) {
      const doc = flow(makeDocx('<w:p>' + run('x') + '</w:p>', { background: bg }));
      expect(doc.sections[0]?.pageSetup.backgroundColor).toBeUndefined();
      expect(doc.sections[0]?.pageSetup.pageBorders).toBeUndefined();
    }
  });
});
