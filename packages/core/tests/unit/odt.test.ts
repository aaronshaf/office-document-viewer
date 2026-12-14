import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { validateDocumentIR, type BlockNode, type FlowDocumentIR, type InlineNode, type ParagraphBlock } from '../../src/index.js';
import { parseOdfBorder, parseOdfLengthPt, parseOdt } from '../../src/formats/odf/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');

const NS_DECL = [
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
  'xmlns:xml="http://www.w3.org/XML/1998/namespace"',
].join(' ');

function makeOdt(body: string, autoStyles = '', extra: Record<string, Uint8Array> = {}): Uint8Array {
  const content = `<?xml version="1.0"?><office:document-content ${NS_DECL}><office:automatic-styles>${autoStyles}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(content),
    ...extra,
  });
}

function flatten(blocks: readonly BlockNode[]): BlockNode[] {
  const out: BlockNode[] = [];
  for (const b of blocks) {
    out.push(b);
    if (b.kind === 'table') for (const r of b.rows) for (const c of r.cells) out.push(...flatten(c.blocks));
  }
  return out;
}

function allBlocks(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => flatten(s.blocks));
}

function inlines(nodes: readonly InlineNode[]): InlineNode[] {
  return nodes.flatMap((n) => (n.kind === 'hyperlink' ? [n, ...inlines(n.children)] : [n]));
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return allBlocks(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

describe('ODF units', () => {
  it('converts lengths to points', () => {
    expect(parseOdfLengthPt('12pt')).toBe(12);
    expect(parseOdfLengthPt('1in')).toBe(72);
    expect(parseOdfLengthPt('2.54cm')).toBeCloseTo(72, 6);
    expect(parseOdfLengthPt('25.4mm')).toBeCloseTo(72, 6);
    expect(parseOdfLengthPt('96px')).toBeCloseTo(72, 6);
    expect(parseOdfLengthPt('1pc')).toBe(12);
    expect(parseOdfLengthPt('-0.5in')).toBe(-36);
    expect(parseOdfLengthPt('auto')).toBeUndefined();
    expect(parseOdfLengthPt(undefined)).toBeUndefined();
  });

  it('parses borders', () => {
    expect(parseOdfBorder('0.5pt solid #000000')).toEqual({ style: 'single', widthPt: 0.5, color: '#000000' });
    expect(parseOdfBorder('none')).toEqual({ style: 'none', widthPt: 0 });
    expect(parseOdfBorder('1pt dashed #ff0000')?.style).toBe('dashed');
    expect(parseOdfBorder(undefined)).toBeUndefined();
  });
});

describe('parseOdt: real corpus file test1.odt', () => {
  const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'test1.odt')));
  const doc = parseOdt(bytes);

  it('produces a valid flow IR without errors', () => {
    expect(doc.kind).toBe('flow');
    expect(doc.format).toBe('odt');
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('reads metadata, fonts and page setup', () => {
    expect(doc.metadata.title).toBe('Document Title');
    expect(doc.metadata.author).toBe('Aaron Shafovaloff');
    expect(doc.metadata.createdAt).toBe('2020-06-24T02:30:00Z');
    expect(doc.fonts.map((f) => f.name)).toEqual(['Calibri', 'Times New Roman', 'Calibri Light']);
    expect(doc.fonts[0]?.genericFamily).toBe('sans-serif');
    expect(doc.fonts[1]?.genericFamily).toBe('serif');
    const page = doc.sections[0]?.pageSetup;
    expect(page?.widthPt).toBe(612);
    expect(page?.heightPt).toBe(792);
    expect(page?.orientation).toBe('portrait');
    expect(page?.marginsPt.left).toBe(72);
    expect(page?.marginsPt.top).toBe(72); // 0.5in margin + 0.5in header
    expect(page?.headerDistancePt).toBe(36);
    expect(doc.sections[0]?.header?.defaultBlocks?.length).toBeGreaterThan(0);
    expect(doc.sections[0]?.footer?.defaultBlocks?.length).toBeGreaterThan(0);
  });

  it('reads text, hyperlink with underline and colour, and the image asset', () => {
    const paras = paragraphs(doc);
    const texts = paras.map((p) => inlines(p.children).filter((n) => n.kind === 'text').map((n) => (n.kind === 'text' ? n.text : '')).join(''));
    expect(texts).toContain('This is text.');
    expect(texts.some((t) => t.startsWith('This is a link'))).toBe(true);

    const link = paras.flatMap((p) => inlines(p.children)).find((n) => n.kind === 'hyperlink');
    expect(link?.kind === 'hyperlink' && link.href).toBe('https://github.com/aaronshaf/docx-viewer');
    const linkText = link?.kind === 'hyperlink' ? link.children[0] : undefined;
    expect(linkText?.kind === 'text' && linkText.style.color).toBe('#0563c1');
    expect(linkText?.kind === 'text' && linkText.style.underline).toBe('single');
    expect(linkText?.kind === 'text' && linkText.style.bold).toBe(false);
    expect(linkText?.kind === 'text' && linkText.style.fontFamily).toBe('Calibri');
    expect(linkText?.kind === 'text' && linkText.style.fontSizePt).toBe(12);

    const image = paras.flatMap((p) => inlines(p.children)).find((n) => n.kind === 'image');
    expect(image?.kind === 'image' && image.alt).toBe('desk globe on table');
    expect(image?.kind === 'image' && image.widthPt).toBeCloseTo(468, 3);
    expect(image?.kind === 'image' && image.heightPt).toBeCloseTo(312.2, 1);
    const asset = image?.kind === 'image' ? doc.assets[image.assetId] : undefined;
    expect(asset?.mimeType).toBe('image/jpeg');
    expect(asset?.bytes.length).toBeGreaterThan(0);
  });

  it('inlines the header shape text and keeps header formatting', () => {
    const header = doc.sections[0]?.header?.defaultBlocks ?? [];
    const texts = flatten(header).flatMap((b) => (b.kind === 'paragraph' ? b.children : []));
    const upper = texts.find((n) => n.kind === 'text' && n.text === 'Document Title');
    expect(upper?.kind === 'text' && upper.style.textTransform).toBe('uppercase');
    expect(upper?.kind === 'text' && upper.style.color).toBe('#ffffff');
    const footerPara = doc.sections[0]?.footer?.defaultBlocks?.[0];
    expect(footerPara?.kind === 'paragraph' && footerPara.style.alignment).toBe('end');
  });

  it('does not emit a page break for a leading break-before', () => {
    expect(doc.sections).toHaveLength(1);
    const first = doc.sections[0]?.blocks[0];
    expect(first?.kind === 'paragraph' && first.pagination.pageBreakBefore).toBeUndefined();
  });
});

describe('parseOdt: synthetic documents', () => {
  it('maps headings, character styles, alignment and spacing', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:h text:outline-level="2" text:style-name="H">Title</text:h>
         <text:p text:style-name="P">Plain <text:span text:style-name="B">bold</text:span><text:span text:style-name="B"> more</text:span> <text:span text:style-name="I">it</text:span><text:tab/>x<text:line-break/>y<text:s text:c="3"/>z</text:p>`,
        `<style:style style:name="H" style:family="paragraph"><style:paragraph-properties fo:text-align="center" fo:margin-top="0.5in" fo:margin-bottom="12pt" fo:keep-with-next="always"/></style:style>
         <style:style style:name="P" style:family="paragraph"><style:paragraph-properties fo:text-align="justify" fo:line-height="150%" fo:margin-left="1in" fo:text-indent="-0.25in" fo:background-color="#ffff00" fo:border="1pt solid #ff0000"/></style:style>
         <style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold" style:text-underline-style="solid" style:text-underline-type="single" fo:color="#FF0000" fo:font-size="14pt" style:text-line-through-type="single"/></style:style>
         <style:style style:name="I" style:family="text"><style:text-properties fo:font-style="italic" style:text-position="super 58%" fo:font-variant="small-caps"/></style:style>`,
      ),
    );
    validateDocumentIR(doc);
    const [h, p] = paragraphs(doc);
    expect(h?.headingLevel).toBe(2);
    expect(h?.style.alignment).toBe('center');
    expect(h?.style.spaceBeforePt).toBe(36);
    expect(h?.style.spaceAfterPt).toBe(12);
    expect(h?.pagination.keepNext).toBe(true);
    expect(p?.style.alignment).toBe('justify');
    expect(p?.style.lineHeight).toBeCloseTo(1.5);
    expect(p?.style.lineHeightRule).toBe('auto');
    expect(p?.style.indentLeftPt).toBe(72);
    expect(p?.style.firstLineIndentPt).toBe(-18);
    expect(p?.style.backgroundColor).toBe('#ffff00');
    expect(p?.style.borders?.top).toEqual({ style: 'single', widthPt: 1, color: '#ff0000' });

    const kids = p?.children ?? [];
    const bold = kids.filter((k) => k.kind === 'text' && k.style.bold === true);
    // identical-style adjacent spans are coalesced
    expect(bold).toHaveLength(1);
    expect(bold[0]?.kind === 'text' && bold[0].text).toBe('bold more');
    expect(bold[0]?.kind === 'text' && bold[0].style).toMatchObject({ underline: 'single', color: '#ff0000', fontSizePt: 14, strikethrough: 'single' });
    const italic = kids.find((k) => k.kind === 'text' && k.style.italic === true);
    expect(italic?.kind === 'text' && italic.style.verticalAlign).toBe('superscript');
    expect(italic?.kind === 'text' && italic.style.textTransform).toBe('small-caps');
    expect(kids.some((k) => k.kind === 'tab')).toBe(true);
    expect(kids.some((k) => k.kind === 'break')).toBe(true);
    const last = kids[kids.length - 1];
    expect(last?.kind === 'text' && last.text).toBe('y   z');
    const spaced = kids.find((k) => k.kind === 'text' && k.text.includes('   '));
    expect(spaced).toBeDefined();
  });

  it('collapses whitespace per ODF rules', () => {
    const doc = parseOdt(makeOdt('<text:p>  a \n   b  <text:span> c</text:span></text:p>'));
    const p = paragraphs(doc)[0];
    const text = (p?.children ?? []).map((n) => (n.kind === 'text' ? n.text : '')).join('');
    expect(text).toBe('a b c');
  });

  it('flattens nested lists with markers and levels', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:list text:style-name="L1">
           <text:list-item><text:p>one</text:p>
             <text:list><text:list-item><text:p>one-a</text:p></text:list-item><text:list-item><text:p>one-b</text:p></text:list-item></text:list>
           </text:list-item>
           <text:list-item><text:p>two</text:p></text:list-item>
         </text:list>
         <text:list text:style-name="L2"><text:list-item><text:p>bullet</text:p></text:list-item></text:list>`,
        `<text:list-style style:name="L1">
           <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/>
           <text:list-level-style-number text:level="2" style:num-format="a" style:num-suffix=")"/>
         </text:list-style>
         <text:list-style style:name="L2"><text:list-level-style-bullet text:level="1" text:bullet-char="–"/></text:list-style>`,
      ),
    );
    validateDocumentIR(doc);
    const items = paragraphs(doc).filter((p) => p.list !== undefined);
    expect(items.map((p) => p.list?.markerText)).toEqual(['1.', 'a)', 'b)', '2.', '–']);
    expect(items.map((p) => p.list?.level)).toEqual([0, 1, 1, 0, 0]);
    expect(items.map((p) => p.list?.ordered)).toEqual([true, true, true, true, false]);
    expect(items[0]?.list?.listId).toBe(items[3]?.list?.listId);
    expect(items[0]?.list?.listId).not.toBe(items[4]?.list?.listId);
  });

  it('builds tables with spans, header rows and covered cells', () => {
    const doc = parseOdt(
      makeOdt(
        `<table:table table:name="T">
           <table:table-column table:style-name="C1" table:number-columns-repeated="2"/>
           <table:table-column table:style-name="C2"/>
           <table:table-header-rows><table:table-row>
             <table:table-cell table:number-columns-spanned="2" table:style-name="CellA"><text:p>head</text:p></table:table-cell>
             <table:covered-table-cell/>
             <table:table-cell><text:p>h3</text:p></table:table-cell>
           </table:table-row></table:table-header-rows>
           <table:table-row>
             <table:table-cell table:number-rows-spanned="2"><text:p>a</text:p></table:table-cell>
             <table:table-cell/>
             <table:table-cell><text:p>c</text:p></table:table-cell>
           </table:table-row>
           <table:table-row>
             <table:covered-table-cell/>
             <table:table-cell><text:p>b2</text:p></table:table-cell>
             <table:table-cell><text:p>c2</text:p></table:table-cell>
           </table:table-row>
         </table:table>`,
        `<style:style style:name="C1" style:family="table-column"><style:table-column-properties style:column-width="1in"/></style:style>
         <style:style style:name="C2" style:family="table-column"><style:table-column-properties style:column-width="2in"/></style:style>
         <style:style style:name="CellA" style:family="table-cell"><style:table-cell-properties fo:background-color="#cccccc" fo:border="0.5pt solid #000000" fo:padding="2pt" style:vertical-align="middle"/></style:style>`,
      ),
    );
    validateDocumentIR(doc);
    const table = doc.sections[0]?.blocks.find((b) => b.kind === 'table');
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(table.columnWidthsPt).toEqual([72, 72, 144]);
    expect(table.widthPt).toBe(288);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]?.isHeader).toBe(true);
    expect(table.rows[0]?.cells).toHaveLength(2);
    const head = table.rows[0]?.cells[0];
    expect(head).toMatchObject({ colSpan: 2, rowSpan: 1, widthPt: 144, backgroundColor: '#cccccc', verticalAlign: 'middle' });
    expect(head?.borders?.top?.widthPt).toBe(0.5);
    expect(head?.paddingPt).toEqual({ top: 2, right: 2, bottom: 2, left: 2 });
    expect(table.rows[1]?.cells[0]?.rowSpan).toBe(2);
    expect(table.rows[1]?.cells[1]?.blocks).toHaveLength(1); // empty cell gets an empty paragraph
    expect(table.rows[2]?.cells).toHaveLength(2); // covered cell skipped
    expect(table.rows[2]?.isHeader).toBe(false);
  });

  it('rejects javascript: links and keeps the text', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:p><text:a xlink:href="javascript:alert(1)">evil</text:a> <text:a xlink:href="mailto:a@b.co">mail</text:a> <text:a xlink:href="#sec">in</text:a></text:p>`,
      ),
    );
    validateDocumentIR(doc);
    const kids = inlines(paragraphs(doc)[0]?.children ?? []);
    const links = kids.filter((k) => k.kind === 'hyperlink');
    expect(links.map((l) => (l.kind === 'hyperlink' ? l.href : ''))).toEqual(['mailto:a@b.co', '#sec']);
    expect(links.map((l) => (l.kind === 'hyperlink' ? l.external : null))).toEqual([true, false]);
    expect(kids.some((k) => k.kind === 'text' && k.text.includes('evil'))).toBe(true);
    const diag = doc.diagnostics.find((d) => d.code === 'UNSAFE_HREF');
    expect(diag?.severity).toBe('warning');
    expect(diag?.count).toBe(1);
  });

  it('survives parent-style-name cycles', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:p text:style-name="A"><text:span text:style-name="X">hi</text:span></text:p>`,
        `<style:style style:name="A" style:family="paragraph" style:parent-style-name="B"><style:paragraph-properties fo:text-align="right"/></style:style>
         <style:style style:name="B" style:family="paragraph" style:parent-style-name="A"><style:text-properties fo:font-weight="bold"/></style:style>
         <style:style style:name="X" style:family="text" style:parent-style-name="X"><style:text-properties fo:font-style="italic"/></style:style>`,
      ),
    );
    validateDocumentIR(doc);
    const p = paragraphs(doc)[0];
    expect(p?.style.alignment).toBe('right');
    const run = p?.children[0];
    expect(run?.kind === 'text' && run.style.bold).toBe(true);
    expect(run?.kind === 'text' && run.style.italic).toBe(true);
    expect(doc.diagnostics.some((d) => d.code === 'STYLE_CYCLE')).toBe(true);
  });

  it('extracts footnotes and endnotes', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:p>Text<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>The note.</text:p></text:note-body></text:note>
          and<text:note text:id="edn1" text:note-class="endnote"><text:note-citation>i</text:note-citation><text:note-body><text:p>End.</text:p></text:note-body></text:note></text:p>`,
      ),
    );
    validateDocumentIR(doc);
    const refs = (paragraphs(doc)[0]?.children ?? []).filter((n) => n.kind === 'footnoteRef');
    expect(refs).toEqual([
      { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
      { kind: 'footnoteRef', noteId: 'en1', noteKind: 'endnote', marker: 'i' },
    ]);
    expect(Object.keys(doc.footnotes).sort()).toEqual(['en1', 'fn1']);
    const note = doc.footnotes['fn1'];
    expect(note?.kind).toBe('footnote');
    const noteText = note?.blocks[0];
    expect(noteText?.kind === 'paragraph' && noteText.children[0]).toMatchObject({ kind: 'text', text: 'The note.' });
  });

  it('inlines images and warns for missing or external ones', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const frame = (href: string): string =>
      `<draw:frame svg:width="2in" svg:height="1in"><draw:image xlink:href="${href}"/><svg:title>T</svg:title></draw:frame>`;
    const doc = parseOdt(
      makeOdt(`<text:p>${frame('Pictures/a.png')}${frame('Pictures/missing.png')}${frame('https://x.test/i.png')}${frame('../evil.png')}</text:p>`, '', {
        'Pictures/a.png': png,
      }),
    );
    validateDocumentIR(doc);
    const imgs = (paragraphs(doc)[0]?.children ?? []).filter((n) => n.kind === 'image');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toMatchObject({ widthPt: 144, heightPt: 72, alt: 'T' });
    expect(doc.assets['img:Pictures/a.png']?.mimeType).toBe('image/png');
    const codes = doc.diagnostics.map((d) => d.code);
    expect(codes).toContain('MISSING_PART');
    expect(codes).toContain('EXTERNAL_IMAGE');
    expect(codes).toContain('UNSAFE_PATH');
  });

  it('splits sections at master-page changes and reads landscape layouts', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS_DECL}>
      <office:automatic-styles>
        <style:page-layout style:name="PLa"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/></style:page-layout>
        <style:page-layout style:name="PLb"><style:page-layout-properties fo:page-width="29.7cm" fo:page-height="21cm" style:print-orientation="landscape" fo:margin="1in"/></style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="MA" style:page-layout-name="PLa"/>
        <style:master-page style:name="MB" style:page-layout-name="PLb"><style:header><text:p>H</text:p></style:header></style:master-page>
      </office:master-styles></office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS_DECL}><office:automatic-styles>
        <style:style style:name="PB" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>
        <style:style style:name="PBm" style:family="paragraph" style:master-page-name="MB"><style:paragraph-properties fo:break-before="page"/></style:style>
      </office:automatic-styles><office:body><office:text>
        <text:p>first</text:p><text:p text:style-name="PBm">landscape</text:p><text:p text:style-name="PB">after</text:p>
      </office:text></office:body></office:document-content>`;
    const doc = parseOdt(
      zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(content),
        'styles.xml': strToU8(styles),
      }),
    );
    validateDocumentIR(doc);
    expect(doc.sections).toHaveLength(2);
    expect(doc.sections[0]?.pageSetup.widthPt).toBeCloseTo(595.28, 1);
    expect(doc.sections[1]?.pageSetup.orientation).toBe('landscape');
    expect(doc.sections[1]?.pageSetup.marginsPt.left).toBe(72);
    expect(doc.sections[1]?.header?.defaultBlocks).toHaveLength(1);
    expect(doc.sections[0]?.header).toBeUndefined();
    // leading break dropped for the section start, kept mid-section
    const second = doc.sections[1]?.blocks;
    expect(second?.[0]?.kind === 'paragraph' && second[0].pagination.pageBreakBefore).toBeUndefined();
    expect(second?.[1]?.kind === 'paragraph' && second[1].pagination.pageBreakBefore).toBe(true);
  });

  it('rejects non-text ODF packages and bounds hostile repeat counts', () => {
    const ods = zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.spreadsheet'),
      'content.xml': strToU8('<a/>'),
    });
    expect(() => parseOdt(ods)).toThrow(/OpenDocument text/);

    const doc = parseOdt(
      makeOdt(
        `<table:table><table:table-column/><table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"/></table:table-row></table:table>`,
      ),
    );
    validateDocumentIR(doc);
    const table = doc.sections[0]?.blocks[0];
    expect(table?.kind === 'table' && table.rows.length).toBeLessThanOrEqual(1000);
  });

  it('extracts tracked-changes deletions and insertions with author and date metadata', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:tracked-changes>
           <text:changed-region xml:id="ct-del">
             <text:deletion>
               <office:change-info>
                 <dc:creator>Alice</dc:creator>
                 <dc:date>2026-01-15T10:00:00Z</dc:date>
               </office:change-info>
               <text:p>removed</text:p>
             </text:deletion>
           </text:changed-region>
           <text:changed-region text:id="ct-ins">
             <text:insertion>
               <office:change-info>
                 <dc:creator>Bob</dc:creator>
                 <dc:date>2026-01-16T11:30:00Z</dc:date>
               </office:change-info>
             </text:insertion>
           </text:changed-region>
         </text:tracked-changes>
         <text:p>Before <text:change text:change-id="ct-del"/><text:change-start text:change-id="ct-ins"/>inserted<text:change-end text:change-id="ct-ins"/> after.</text:p>`,
      ),
    );
    validateDocumentIR(doc);
    const runs = (paragraphs(doc)[0]?.children ?? []).filter((n) => n.kind === 'text');
    expect(runs.map((r) => ({ text: r.text, revision: r.revision }))).toEqual([
      { text: 'Before ', revision: undefined },
      {
        text: 'removed',
        revision: { kind: 'del', author: 'Alice', date: '2026-01-15T10:00:00Z' },
      },
      {
        text: 'inserted',
        revision: { kind: 'ins', author: 'Bob', date: '2026-01-16T11:30:00Z' },
      },
      { text: ' after.', revision: undefined },
    ]);
  });

  it('extracts point and named range office:annotation comments', () => {
    const doc = parseOdt(
      makeOdt(
        `<text:p>Point target<office:annotation><dc:creator>Reviewer</dc:creator><meta:creator-initials>RV</meta:creator-initials><dc:date>2026-02-01T08:00:00Z</dc:date><text:p>Point note</text:p></office:annotation> plain</text:p>
         <text:p>Before <office:annotation office:name="ann1"><dc:creator>Editor</dc:creator><dc:date>2026-02-02T09:00:00Z</dc:date><text:p>Range line 1</text:p><text:p>Range line 2</text:p></office:annotation>inside <text:span text:style-name="B">bold</text:span><office:annotation-end office:name="ann1"/> outside.</text:p>`,
        `<style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>`,
      ),
    );
    validateDocumentIR(doc);
    expect(doc.comments).toEqual({
      c1: {
        id: 'c1',
        author: 'Reviewer',
        initials: 'RV',
        date: '2026-02-01T08:00:00Z',
        text: 'Point note',
      },
      ann1: {
        id: 'ann1',
        author: 'Editor',
        date: '2026-02-02T09:00:00Z',
        text: 'Range line 1\nRange line 2',
      },
    });

    const [p1, p2] = paragraphs(doc);
    const p1Runs = (p1?.children ?? []).filter((n) => n.kind === 'text');
    expect(p1Runs.map((r) => ({ text: r.text, commentIds: r.commentIds }))).toEqual([
      { text: 'Point target', commentIds: ['c1'] },
      { text: ' plain', commentIds: undefined },
    ]);

    const p2Runs = (p2?.children ?? []).filter((n) => n.kind === 'text');
    expect(p2Runs.map((r) => ({ text: r.text, commentIds: r.commentIds }))).toEqual([
      { text: 'Before ', commentIds: undefined },
      { text: 'inside ', commentIds: ['ann1'] },
      { text: 'bold', commentIds: ['ann1'] },
      { text: ' outside.', commentIds: undefined },
    ]);
  });
});
