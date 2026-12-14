import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  NumberingState,
  parseDocument,
  parseNumbering,
  validateDocumentIR,
  type FlowDocumentIR,
  type ParagraphBlock,
  type PresentationIR,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';
import { parseOdp, parseOdt } from '../../src/formats/odf/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="urn:oasis:names:tc:opendocument:xmlns:xlink:1.0"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
].join(' ');

// Use canonical XLink URI for ODF tests.
const ODF_NS_DECL = ODF_NS.replace(
  'xmlns:xlink="urn:oasis:names:tc:opendocument:xmlns:xlink:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
);

const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG_1X1 = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));

function makeDocx(pkg: { body: string; styles?: string; footnotes?: string; endnotes?: string }): FlowDocumentIR {
  const overrides = [
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
  ];
  const rels: string[] = [];
  const parts: Record<string, Uint8Array> = {};
  const add = (name: string, root: string, type: string, target: string, ct: string, inner: string): void => {
    overrides.push(`<Override PartName="/${name}" ContentType="${ct}"/>`);
    rels.push(`<Relationship Id="rId${rels.length + 1}" Type="${R}/${type}" Target="${target}"/>`);
    parts[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="${W}" xmlns:r="${R}">${inner}</w:${root}>`);
  };
  if (pkg.styles !== undefined) {
    add('word/styles.xml', 'styles', 'styles', 'styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml', pkg.styles);
  }
  if (pkg.footnotes !== undefined) {
    add('word/footnotes.xml', 'footnotes', 'footnotes', 'footnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml', pkg.footnotes);
  }
  if (pkg.endnotes !== undefined) {
    add('word/endnotes.xml', 'endnotes', 'endnotes', 'endnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml', pkg.endnotes);
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${pkg.body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${rels.join('')}</Relationships>`,
    ),
    ...parts,
  });
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow document');
  validateDocumentIR(doc);
  return doc;
}

function makeOdt(opts: {
  body: string;
  autoStyles?: string;
  contentFonts?: string;
  stylesXml?: string;
  extra?: Record<string, Uint8Array>;
}): FlowDocumentIR {
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS_DECL}>${
    opts.contentFonts !== undefined ? `<office:font-face-decls>${opts.contentFonts}</office:font-face-decls>` : ''
  }<office:automatic-styles>${opts.autoStyles ?? ''}</office:automatic-styles><office:body><office:text>${opts.body}</office:text></office:body></office:document-content>`;
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(content),
    ...(opts.stylesXml !== undefined ? { 'styles.xml': strToU8(opts.stylesXml) } : {}),
    ...(opts.extra ?? {}),
  };
  const doc = parseOdt(zipSync(files));
  validateDocumentIR(doc);
  return doc;
}

function makeOdp(pagesXml: string, extra: Record<string, Uint8Array> = {}): PresentationIR {
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS_DECL}><office:body><office:presentation>${pagesXml}</office:presentation></office:body></office:document-content>`;
  const doc = parseOdp(
    zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
      'content.xml': strToU8(content),
      ...extra,
    }),
  );
  validateDocumentIR(doc);
  return doc;
}

const paragraphsOf = (doc: FlowDocumentIR): ParagraphBlock[] =>
  doc.sections.flatMap((s) => s.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');

const firstTableOf = (doc: FlowDocumentIR): TableBlock => {
  const t = doc.sections.flatMap((s) => s.blocks).find((b): b is TableBlock => b.kind === 'table');
  if (!t) throw new Error('expected table');
  return t;
};

const textRunsOf = (p: ParagraphBlock | undefined): TextRunNode[] =>
  (p?.children ?? []).filter((n): n is TextRunNode => n.kind === 'text');

// ===========================================================================
// Part A — OOXML / WML Compliance Fixes
// ===========================================================================

describe('Part A: OOXML/WML fact compliance fixes', () => {
  it('1a. wml.rPr.shd.precedence: auto foreground checks highlight before shd backgroundColor', () => {
    const doc = makeDocx({
      body: [
        // Dark shading + bright yellow highlight -> effective bg is yellow (light) -> auto text does NOT flip to white
        `<w:p><w:r><w:rPr><w:color w:val="auto"/><w:shd w:val="clear" w:fill="000000"/><w:highlight w:val="yellow"/></w:rPr><w:t>yellow-over-black</w:t></w:r></w:p>`,
        // White shading + black highlight -> effective bg is black (dark) -> auto text flips to white
        `<w:p><w:r><w:rPr><w:color w:val="auto"/><w:shd w:val="clear" w:fill="FFFFFF"/><w:highlight w:val="black"/></w:rPr><w:t>black-hl</w:t></w:r></w:p>`,
        // Dark shading + highlight="none" -> falls back to dark shading -> auto text flips to white
        `<w:p><w:r><w:rPr><w:color w:val="auto"/><w:shd w:val="clear" w:fill="000000"/><w:highlight w:val="none"/></w:rPr><w:t>none-hl</w:t></w:r></w:p>`,
        // Omitted color + dark highlight (no shd) -> flips to white
        `<w:p><w:r><w:rPr><w:highlight w:val="darkBlue"/></w:rPr><w:t>darkblue-hl</w:t></w:r></w:p>`,
      ].join(''),
    });
    const paras = paragraphsOf(doc);
    expect(textRunsOf(paras[0])[0]?.style.color).toBeUndefined();
    expect(textRunsOf(paras[0])[0]?.style.highlight).toBe('#ffff00');
    expect(textRunsOf(paras[1])[0]?.style.color).toBe('#ffffff');
    expect(textRunsOf(paras[2])[0]?.style.color).toBe('#ffffff');
    expect(textRunsOf(paras[3])[0]?.style.color).toBe('#ffffff');
  });

  it('1b. w:u/@w:color="auto" clears an inherited underlineColor in toRunStyle', () => {
    const doc = makeDocx({
      styles: `
        <w:style w:type="character" w:styleId="RedLink">
          <w:name w:val="RedLink"/>
          <w:rPr><w:u w:val="single" w:color="FF0000"/></w:rPr>
        </w:style>`,
      body: [
        `<w:p><w:r><w:rPr><w:rStyle w:val="RedLink"/></w:rPr><w:t>inherited</w:t></w:r></w:p>`,
        `<w:p><w:r><w:rPr><w:rStyle w:val="RedLink"/><w:u w:val="single" w:color="auto"/></w:rPr><w:t>cleared</w:t></w:r></w:p>`,
      ].join(''),
    });
    const [p0, p1] = paragraphsOf(doc);
    expect(textRunsOf(p0)[0]?.style).toMatchObject({ underline: 'single', underlineColor: '#ff0000' });
    expect(textRunsOf(p1)[0]?.style.underline).toBe('single');
    expect(textRunsOf(p1)[0]?.style.underlineColor).toBeUndefined();
  });

  it('1c. parseCellMargins treats w:type="nil" as 0 even without w:w, clearing inherited tblCellMar', () => {
    const doc = makeDocx({
      styles: `
        <w:style w:type="table" w:styleId="PaddedTbl">
          <w:name w:val="PaddedTbl"/>
          <w:tblPr><w:tblCellMar><w:top w:w="120" w:type="dxa"/><w:left w:w="200" w:type="dxa"/></w:tblCellMar></w:tblPr>
        </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="PaddedTbl"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>
        <w:tr>
          <w:tc><w:tcPr><w:tcMar><w:left w:type="nil"/><w:top w:type="nil"/></w:tcMar></w:tcPr><w:p><w:r><w:t>zero</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr/><w:p><w:r><w:t>inherited</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>`,
    });
    const tbl = firstTableOf(doc);
    expect(tbl.rows[0]?.cells[0]?.paddingPt).toMatchObject({ top: 0, left: 0 });
    expect(tbl.rows[0]?.cells[1]?.paddingPt).toMatchObject({ top: 6, left: 10 });
  });

  it('2a. wml.pPr.ind prefers start/end over left/right and allows hanging="0" to cancel inherited hanging indent', () => {
    const doc = makeDocx({
      styles: `
        <w:style w:type="paragraph" w:styleId="Hanging">
          <w:name w:val="Hanging"/>
          <w:pPr><w:ind w:start="720" w:hanging="360"/></w:pPr>
        </w:style>`,
      body: [
        `<w:p><w:pPr><w:ind w:left="200" w:start="720" w:right="100" w:end="360"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>`,
        `<w:p><w:pPr><w:pStyle w:val="Hanging"/></w:pPr><w:r><w:t>b</w:t></w:r></w:p>`,
        `<w:p><w:pPr><w:pStyle w:val="Hanging"/><w:ind w:hanging="0"/></w:pPr><w:r><w:t>c</w:t></w:r></w:p>`,
      ].join(''),
    });
    const [p0, p1, p2] = paragraphsOf(doc);
    expect(p0?.style).toMatchObject({ indentLeftPt: 36, indentRightPt: 18 });
    expect(p1?.style).toMatchObject({ indentLeftPt: 36, firstLineIndentPt: -18 });
    expect(p2?.style.firstLineIndentPt).toBe(0);
    expect(Object.is(p2?.style.firstLineIndentPt, -0)).toBe(false);
  });

  it('2b. wml.rPr.rtl emits direction="ltr" for <w:rtl w:val="0"/> as well as "rtl" for <w:rtl/>', () => {
    const doc = makeDocx({
      styles: `
        <w:style w:type="paragraph" w:styleId="RtlPara">
          <w:name w:val="RtlPara"/>
          <w:rPr><w:rtl/></w:rPr>
        </w:style>`,
      body: `<w:p>
        <w:pPr><w:pStyle w:val="RtlPara"/></w:pPr>
        <w:r><w:t>rtl-run</w:t></w:r>
        <w:r><w:rPr><w:rtl w:val="0"/></w:rPr><w:t>ltr-override</w:t></w:r>
      </w:p>
      <w:p><w:r><w:t>neutral</w:t></w:r></w:p>`,
    });
    const [p0, p1] = paragraphsOf(doc);
    const runs0 = textRunsOf(p0);
    expect(runs0[0]?.style.direction).toBe('rtl');
    expect(runs0[1]?.style.direction).toBe('ltr');
    expect(textRunsOf(p1)[0]?.style.direction).toBeUndefined();
  });

  it('3. wml.trPr.tblHeader only marks a contiguous leading prefix and widthOf handles w:type="nil"', () => {
    const doc = makeDocx({
      body: `<w:tbl>
        <w:tblPr/>
        <w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="1440"/></w:tblGrid>
        <w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:tcW w:type="nil"/></w:tcPr><w:p><w:r><w:t>h1</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:tcW w:w="1440" w:type="dxa"/></w:tcPr><w:p/></w:tc></w:tr>
        <w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>h2</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>
        <w:tr><w:trPr/><w:tc><w:p><w:r><w:t>body</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>
        <w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>non-leading</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>
      </w:tbl>`,
    });
    const tbl = firstTableOf(doc);
    expect(tbl.rows.map((r) => r.isHeader)).toEqual([true, true, false, false]);
    // Cell 0 had tcW type="nil" so it falls back to tblGrid width (144pt); cell 1 has explicit dxa (72pt).
    expect(tbl.rows[0]?.cells[0]?.widthPt).toBe(144);
    expect(tbl.rows[0]?.cells[1]?.widthPt).toBe(72);
  });

  it('4a. wml numbering counts 0, 1, 2... for w:start="0" and w:startOverride="0"', () => {
    const defs = parseNumbering(
      `<w:numbering xmlns:w="${W}">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="0"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="5"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1)"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="0"/></w:lvlOverride></w:num>
      </w:numbering>`,
      undefined,
    );
    const st = new NumberingState(defs);
    expect([0, 0, 0].map((l) => st.next('1', l)?.meta.markerText)).toEqual(['0.', '1.', '2.']);
    expect([0, 0, 0].map((l) => st.next('2', l)?.meta.markerText)).toEqual(['0)', '1)', '2)']);
  });

  it('4b. wml.lvlRestart restarts deeper level j iff ilvl <= restart - 1 (0 = never, absent = any higher level)', () => {
    const defs = parseNumbering(
      `<w:numbering xmlns:w="${W}">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl>
          <w:lvl w:ilvl="2"><w:start w:val="1"/><w:lvlRestart w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%3"/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl>
          <w:lvl w:ilvl="2"><w:start w:val="1"/><w:lvlRestart w:val="2"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%3"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
      undefined,
    );
    const st = new NumberingState(defs);
    // numId=1: level 2 has lvlRestart="1" (restarts ONLY on ilvl=0, NOT ilvl=1)
    expect(st.next('1', 0)?.meta.markerText).toBe('1');
    expect(st.next('1', 1)?.meta.markerText).toBe('1.1');
    expect(st.next('1', 2)?.meta.markerText).toBe('1');
    expect(st.next('1', 2)?.meta.markerText).toBe('2');
    expect(st.next('1', 1)?.meta.markerText).toBe('1.2'); // ilvl=1 > threshold 0 -> does NOT reset level 2
    expect(st.next('1', 2)?.meta.markerText).toBe('3');
    expect(st.next('1', 0)?.meta.markerText).toBe('2');   // ilvl=0 <= threshold 0 -> resets level 2!
    expect(st.next('1', 2)?.meta.markerText).toBe('1');

    // numId=2: level 2 has lvlRestart="2" (restarts on ilvl=0 AND ilvl=1)
    expect(st.next('2', 0)?.meta.markerText).toBe('1');
    expect(st.next('2', 2)?.meta.markerText).toBe('1');
    expect(st.next('2', 2)?.meta.markerText).toBe('2');
    expect(st.next('2', 0)?.meta.markerText).toBe('2');   // ilvl=0 <= threshold 1 -> resets level 2!
    expect(st.next('2', 2)?.meta.markerText).toBe('1');
    expect(st.next('2', 1)?.meta.markerText).toBe('2.1'); // ilvl=1 <= threshold 1 -> resets level 2!
    expect(st.next('2', 2)?.meta.markerText).toBe('1');
  });

  it('5. wml.footnote.ref w:customMarkFollows="1" does not increment automatic footnote/endnote counters', () => {
    const doc = makeDocx({
      footnotes: `
        <w:footnote w:id="1"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:footnote>
        <w:footnote w:id="2"><w:p><w:r><w:t>Custom</w:t></w:r></w:p></w:footnote>
        <w:footnote w:id="3"><w:p><w:r><w:t>Second auto</w:t></w:r></w:p></w:footnote>`,
      endnotes: `
        <w:endnote w:id="1"><w:p><w:r><w:t>End 1</w:t></w:r></w:p></w:endnote>
        <w:endnote w:id="2"><w:p><w:r><w:t>End custom</w:t></w:r></w:p></w:endnote>
        <w:endnote w:id="3"><w:p><w:r><w:t>End 2</w:t></w:r></w:p></w:endnote>`,
      body: `<w:p>
        <w:r><w:t>A</w:t><w:footnoteReference w:id="1"/></w:r>
        <w:r><w:footnoteReference w:id="2" w:customMarkFollows="1"/><w:t>*</w:t></w:r>
        <w:r><w:t>B</w:t><w:footnoteReference w:id="3"/></w:r>
        <w:r><w:t>C</w:t><w:endnoteReference w:id="1"/></w:r>
        <w:r><w:endnoteReference w:id="2" w:customMarkFollows="true"/><w:t>†</w:t></w:r>
        <w:r><w:t>D</w:t><w:endnoteReference w:id="3"/></w:r>
      </w:p>`,
    });
    const refs = (paragraphsOf(doc)[0]?.children ?? []).filter((n) => n.kind === 'footnoteRef');
    expect(refs).toEqual([
      { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
      { kind: 'footnoteRef', noteId: 'fn2', noteKind: 'footnote', marker: '*', customMark: true },
      { kind: 'footnoteRef', noteId: 'fn3', noteKind: 'footnote', marker: '2' },
      { kind: 'footnoteRef', noteId: 'en1', noteKind: 'endnote', marker: 'i' },
      { kind: 'footnoteRef', noteId: 'en2', noteKind: 'endnote', marker: '†', customMark: true },
      { kind: 'footnoteRef', noteId: 'en3', noteKind: 'endnote', marker: 'ii' },
    ]);
  });

  it('5b. w:cnfStyle row flags (w:trPr) merge with column-only cell flags (w:tcPr) so corner cell (0,0) keeps firstRow styling', () => {
    const doc = makeDocx({
      styles: `
        <w:style w:type="table" w:styleId="GridHdr">
          <w:name w:val="GridHdr"/>
          <w:tblStylePr w:type="firstRow">
            <w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>
            <w:tcPr><w:shd w:val="clear" w:fill="4472C4"/></w:tcPr>
          </w:tblStylePr>
          <w:tblStylePr w:type="firstCol">
            <w:rPr><w:b/></w:rPr>
          </w:tblStylePr>
        </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="GridHdr"/><w:tblLook w:firstRow="1" w:firstColumn="1"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>
        <w:tr>
          <w:trPr><w:cnfStyle w:val="100000000000" w:firstRow="1"/></w:trPr>
          <w:tc><w:tcPr><w:cnfStyle w:val="001000000000" w:firstColumn="1"/></w:tcPr><w:p><w:r><w:t>Corner</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr/><w:p><w:r><w:t>Header2</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>`,
    });
    const tbl = firstTableOf(doc);
    const corner = tbl.rows[0]?.cells[0];
    const hdr2 = tbl.rows[0]?.cells[1];
    expect(corner?.backgroundColor?.toLowerCase()).toBe('#4472c4');
    expect(hdr2?.backgroundColor?.toLowerCase()).toBe('#4472c4');
    const cornerRun = corner?.blocks[0]?.kind === 'paragraph' ? textRunsOf(corner.blocks[0])[0] : undefined;
    expect(cornerRun?.style.color?.toLowerCase()).toBe('#ffffff');
    expect(cornerRun?.style.bold).toBe(true);
  });
});

// ===========================================================================
// Part B — ODF / ODT / ODP Compliance Fixes
// ===========================================================================

describe('Part B: ODF/ODT/ODP fact compliance fixes', () => {
  it('6. P0 odf.p.line-height: fixed length and line-height-at-least populate lineHeightPt (not lineHeight), and normal resets inherited lineHeight', () => {
    const doc = makeOdt({
      autoStyles: `
        <style:style style:name="ParentPct" style:family="paragraph">
          <style:paragraph-properties fo:line-height="150%"/>
        </style:style>
        <style:style style:name="Exact" style:family="paragraph" style:parent-style-name="ParentPct">
          <style:paragraph-properties fo:line-height="18pt"/>
        </style:style>
        <style:style style:name="AtLeast" style:family="paragraph" style:parent-style-name="ParentPct">
          <style:paragraph-properties style:line-height-at-least="20pt"/>
        </style:style>
        <style:style style:name="ResetFromExact" style:family="paragraph" style:parent-style-name="Exact">
          <style:paragraph-properties fo:line-height="normal"/>
        </style:style>
        <style:style style:name="ResetFromPct" style:family="paragraph" style:parent-style-name="ParentPct">
          <style:paragraph-properties fo:line-height="normal"/>
        </style:style>`,
      body: `
        <text:p text:style-name="Exact">exact</text:p>
        <text:p text:style-name="AtLeast">at-least</text:p>
        <text:p text:style-name="ResetFromExact">reset-exact</text:p>
        <text:p text:style-name="ResetFromPct">reset-pct</text:p>`,
    });
    const [exact, atLeast, resetExact, resetPct] = paragraphsOf(doc);
    expect(exact?.style.lineHeightPt).toBe(18);
    expect(exact?.style.lineHeightRule).toBe('exact');
    expect(exact?.style.lineHeight).toBeUndefined();

    expect(atLeast?.style.lineHeightPt).toBe(20);
    expect(atLeast?.style.lineHeightRule).toBe('atLeast');
    expect(atLeast?.style.lineHeight).toBeUndefined();

    expect(resetExact?.style.lineHeight).toBeUndefined();
    expect(resetExact?.style.lineHeightPt).toBeUndefined();
    expect(resetExact?.style.lineHeightRule).toBe('auto');

    expect(resetPct?.style.lineHeight).toBeUndefined();
    expect(resetPct?.style.lineHeightPt).toBeUndefined();
    expect(resetPct?.style.lineHeightRule).toBe('auto');
  });

  it('7. odf.header-footer.display skips headers/footers with style:display="false"', () => {
    const stylesXml = `<?xml version="1.0"?><office:document-styles ${ODF_NS_DECL}>
      <office:automatic-styles>
        <style:page-layout style:name="PL1">
          <style:page-layout-properties fo:page-width="8.5in" fo:page-height="11in" fo:margin="1in"/>
          <style:header-style><style:header-footer-properties fo:min-height="0.5in"/></style:header-style>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="PL1">
          <style:header style:display="false"><text:p>Hidden Header</text:p></style:header>
          <style:footer><text:p>Visible Footer</text:p></style:footer>
          <style:footer-left style:display="false"><text:p>Hidden Even Footer</text:p></style:footer-left>
        </style:master-page>
      </office:master-styles>
    </office:document-styles>`;
    const doc = makeOdt({ body: '<text:p>Body</text:p>', stylesXml });
    const sec = doc.sections[0];
    expect(sec?.header).toBeUndefined();
    expect(sec?.footer?.defaultBlocks).toHaveLength(1);
    expect(sec?.footer?.evenBlocks).toBeUndefined();
    expect(sec?.pageSetup.evenAndOddHeaders).toBe(false);
    // Disabled header must not inflate the top margin.
    expect(sec?.pageSetup.marginsPt.top).toBe(72);
  });

  it('8. odf.tabStops & odf.tabStopDistance parse paragraph tab stops and defaultTabStopPt', () => {
    const stylesXml = `<?xml version="1.0"?><office:document-styles ${ODF_NS_DECL}>
      <office:styles>
        <style:default-style style:family="paragraph">
          <style:paragraph-properties style:tab-stop-distance="0.5in"/>
        </style:default-style>
      </office:styles>
    </office:document-styles>`;
    const doc = makeOdt({
      stylesXml,
      autoStyles: `
        <style:style style:name="P1" style:family="paragraph">
          <style:paragraph-properties>
            <style:tab-stops>
              <style:tab-stop style:position="4in" style:type="right" style:leader-style="dotted" style:leader-text="."/>
              <style:tab-stop style:position="1in" style:type="left"/>
              <style:tab-stop style:position="2in" style:type="center" style:leader-style="dash"/>
              <style:tab-stop style:position="3in" style:type="char" style:leader-style="solid" style:leader-text="_"/>
            </style:tab-stops>
          </style:paragraph-properties>
        </style:style>`,
      body: '<text:p text:style-name="P1">tabs</text:p>',
    });
    expect(doc.sections[0]?.pageSetup.defaultTabStopPt).toBe(36);
    expect(paragraphsOf(doc)[0]?.style.tabStops).toEqual([
      { positionPt: 72, alignment: 'left' },
      { positionPt: 144, alignment: 'center', leader: 'hyphen' },
      { positionPt: 216, alignment: 'decimal', leader: 'underscore' },
      { positionPt: 288, alignment: 'right', leader: 'dot' },
    ]);
  });

  it('9. odf.columns parses columnGapPt & columnRule and odf.text.section skips text:display="none"', () => {
    const stylesXml = `<?xml version="1.0"?><office:document-styles ${ODF_NS_DECL}>
      <office:automatic-styles>
        <style:page-layout style:name="PL1">
          <style:page-layout-properties fo:page-width="8.5in" fo:page-height="11in">
            <style:columns fo:column-count="2" fo:column-gap="0.5in">
              <style:column-sep style:style="solid" style:width="0.5pt"/>
            </style:columns>
          </style:page-layout-properties>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="PL1"/>
      </office:master-styles>
    </office:document-styles>`;
    const doc = makeOdt({
      stylesXml,
      body: `
        <text:section text:name="Visible"><text:p>Shown</text:p></text:section>
        <text:section text:name="Hidden" text:display="none"><text:p>Secret</text:p></text:section>`,
    });
    expect(doc.sections[0]?.pageSetup.columns).toBe(2);
    expect(doc.sections[0]?.pageSetup.columnGapPt).toBe(36);
    expect(doc.sections[0]?.pageSetup.columnRule).toBe(true);
    const texts = paragraphsOf(doc).map((p) => textRunsOf(p).map((r) => r.text).join(''));
    expect(texts).toEqual(['Shown']);
  });

  it('10. odf.draw.fallback prefers decodable draw:image over .svm and supports inline office:binary-data', () => {
    const svmBytes = new Uint8Array([0x56, 0x43, 0x4c, 0x4d, 0x54, 0x46, 0x00, 0x01]);
    const doc = makeOdt({
      body: `<text:p>
        <draw:frame svg:width="2in" svg:height="1in">
          <draw:image xlink:href="Pictures/drawing.svm"/>
          <draw:image xlink:href="Pictures/drawing.png"/>
        </draw:frame>
        <draw:frame svg:width="1in" svg:height="1in">
          <draw:image xlink:href="Pictures/only.svm"/>
        </draw:frame>
        <draw:frame svg:width="1in" svg:height="1in">
          <draw:image><office:binary-data>${PNG_1X1_B64}</office:binary-data></draw:image>
        </draw:frame>
      </text:p>`,
      extra: {
        'Pictures/drawing.svm': svmBytes,
        'Pictures/drawing.png': PNG_1X1,
        'Pictures/only.svm': svmBytes,
      },
    });
    const imgs = (paragraphsOf(doc)[0]?.children ?? []).filter((n) => n.kind === 'image');
    expect(imgs).toHaveLength(3);
    expect(imgs[0]?.kind === 'image' && imgs[0].assetId).toBe('img:Pictures/drawing.png');
    expect(doc.assets['img:Pictures/drawing.png']?.mimeType).toBe('image/png');
    expect(doc.assets['img:Pictures/drawing.svm']).toBeUndefined();

    expect(imgs[1]?.kind === 'image' && imgs[1].assetId).toBe('img:Pictures/only.svm');

    const inlineId = imgs[2]?.kind === 'image' ? imgs[2].assetId : '';
    expect(inlineId).toBe('img:inline-1');
    expect(doc.assets[inlineId]?.mimeType).toBe('image/png');
    expect(doc.assets[inlineId]?.bytes).toEqual(PNG_1X1);
  });

  it('11. odf.fontFaceDecls strips comma-separated quoted lists, stores primary family as descriptor.name, and prefers style:font-name over fo:font-family', () => {
    const doc = makeOdt({
      contentFonts: `
        <style:font-face style:name="BodyFont" svg:font-family="'Liberation Serif', 'Times New Roman', serif" style:font-family-generic="roman"/>`,
      autoStyles: `
        <style:style style:name="T1" style:family="text">
          <style:text-properties style:font-name="BodyFont" fo:font-family="'Wrong Font', sans-serif"/>
        </style:style>
        <style:style style:name="T2" style:family="text">
          <style:text-properties fo:font-family="'Noto Sans', Arial, sans-serif"/>
        </style:style>`,
      body: `<text:p><text:span text:style-name="T1">one</text:span><text:span text:style-name="T2">two</text:span></text:p>`,
    });
    expect(doc.fonts).toEqual([
      { name: 'Liberation Serif', altNames: ['BodyFont'], genericFamily: 'serif' },
    ]);
    const runs = textRunsOf(paragraphsOf(doc)[0]);
    expect(runs[0]?.style.fontFamily).toBe('Liberation Serif');
    expect(runs[1]?.style.fontFamily).toBe('Noto Sans');
  });

  it('12. odf.annotation.range leak guard keeps unclosed named office:annotation as point annotation', () => {
    const doc = makeOdt({
      body: `
        <text:p>Target<office:annotation office:name="__Annotation__1"><dc:creator>Ada</dc:creator><text:p>Point comment</text:p></office:annotation> after.</text:p>
        <text:p>Next paragraph must not inherit comment.</text:p>`,
    });
    const [p0, p1] = paragraphsOf(doc);
    const runs0 = textRunsOf(p0);
    const runs1 = textRunsOf(p1);
    expect(runs0).toEqual([
      expect.objectContaining({ text: 'Target', commentIds: ['__Annotation__1'] }),
      expect.objectContaining({ text: ' after.' }),
    ]);
    expect(runs0[1]?.commentIds).toBeUndefined();
    expect(runs1[0]?.commentIds).toBeUndefined();
  });

  it('13. odf.tblRowHeight sets heightRule="exact" for row-height and "atLeast" for min-row-height', () => {
    const doc = makeOdt({
      autoStyles: `
        <style:style style:name="Rexact" style:family="table-row"><style:table-row-properties style:row-height="24pt"/></style:style>
        <style:style style:name="Rmin" style:family="table-row"><style:table-row-properties style:min-row-height="18pt"/></style:style>`,
      body: `<table:table>
        <table:table-column/>
        <table:table-row table:style-name="Rexact"><table:table-cell><text:p>a</text:p></table:table-cell></table:table-row>
        <table:table-row table:style-name="Rmin"><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row>
        <table:table-row><table:table-cell><text:p>c</text:p></table:table-cell></table:table-row>
      </table:table>`,
    });
    const tbl = firstTableOf(doc);
    expect(tbl.rows[0]).toMatchObject({ heightPt: 24, heightRule: 'exact' });
    expect(tbl.rows[1]).toMatchObject({ heightPt: 18, heightRule: 'atLeast' });
    expect(tbl.rows[2]?.heightPt).toBeUndefined();
    expect(tbl.rows[2]?.heightRule).toBeUndefined();
  });

  it('14. odf.impress skips presentation:placeholder="true", honors draw:z-index, and traverses draw:g groups', () => {
    const doc = makeOdp(`
      <draw:page draw:name="Slide1">
        <draw:frame presentation:class="title" presentation:placeholder="true" svg:x="1in" svg:y="1in" svg:width="5in" svg:height="1in">
          <draw:text-box><text:p>Click to add title</text:p></draw:text-box>
        </draw:frame>
        <draw:frame draw:z-index="10" svg:x="1in" svg:y="2in" svg:width="4in" svg:height="1in">
          <draw:text-box><text:p>Top layer</text:p></draw:text-box>
        </draw:frame>
        <draw:g>
          <draw:frame draw:z-index="2" svg:x="1in" svg:y="3in" svg:width="4in" svg:height="1in">
            <draw:text-box><text:p>Grouped item</text:p></draw:text-box>
          </draw:frame>
          <draw:g>
            <draw:custom-shape svg:x="2in" svg:y="4in" svg:width="3in" svg:height="1in">
              <text:p>Deeply grouped</text:p>
            </draw:custom-shape>
          </draw:g>
        </draw:g>
      </draw:page>`);
    const slide = doc.slides[0];
    expect(slide?.elements).toHaveLength(3);
    const summary = slide?.elements.map((e) => ({
      zIndex: e.zIndex,
      text:
        e.content.type === 'text'
          ? e.content.blocks
              .filter((b): b is ParagraphBlock => b.kind === 'paragraph')
              .flatMap((p) => textRunsOf(p).map((r) => r.text))
              .join('')
          : '',
    }));
    expect(summary).toEqual([
      { zIndex: 10, text: 'Top layer' },
      { zIndex: 2, text: 'Grouped item' },
      { zIndex: 2, text: 'Deeply grouped' },
    ]);
  });
});
