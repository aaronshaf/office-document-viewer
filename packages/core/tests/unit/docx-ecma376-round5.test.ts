import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type HyperlinkNode,
  type InlineNode,
  type ParagraphBlock,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';

// ---------------------------------------------------------------------------
// Minimal in-memory .docx builder
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

interface Pkg {
  readonly body: string;
  readonly styles?: string;
  readonly numbering?: string;
  /** Inner XML of the final `w:sectPr` (default: Letter page + 1" margins). */
  readonly sectPr?: string;
  /** Inner XML of `docProps/core.xml`. */
  readonly core?: string;
  /** Extra `Relationship` elements for `word/_rels/document.xml.rels`. */
  readonly rels?: string;
}

const DEFAULT_SECT = `<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>`;

function makeDocx(pkg: Pkg): Uint8Array {
  const overrides = [`<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`];
  const docRels: string[] = [];
  const rootRels = [`<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>`];
  const parts: Record<string, Uint8Array> = {};
  const xmlHead = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

  if (pkg.styles !== undefined) {
    overrides.push(`<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`);
    docRels.push(`<Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/>`);
    parts['word/styles.xml'] = strToU8(`${xmlHead}<w:styles xmlns:w="${W}">${pkg.styles}</w:styles>`);
  }
  if (pkg.numbering !== undefined) {
    overrides.push(`<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`);
    docRels.push(`<Relationship Id="rIdNum" Type="${R}/numbering" Target="numbering.xml"/>`);
    parts['word/numbering.xml'] = strToU8(`${xmlHead}<w:numbering xmlns:w="${W}">${pkg.numbering}</w:numbering>`);
  }
  if (pkg.core !== undefined) {
    overrides.push(`<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`);
    rootRels.push(`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`);
    parts['docProps/core.xml'] = strToU8(
      `${xmlHead}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${pkg.core}</cp:coreProperties>`,
    );
  }
  if (pkg.rels !== undefined) docRels.push(pkg.rels);

  const documentXml = `${xmlHead}<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${pkg.body}<w:sectPr>${pkg.sectPr ?? DEFAULT_SECT}</w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `${xmlHead}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(`${xmlHead}<Relationships xmlns="${REL}">${rootRels.join('')}</Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`${xmlHead}<Relationships xmlns="${REL}">${docRels.join('')}</Relationships>`),
    ...parts,
  });
}

const parse = (pkg: Pkg): FlowDocumentIR => {
  const doc = parseDocument(makeDocx(pkg));
  if (doc.kind !== 'flow') throw new Error('expected flow document');
  return doc;
};
const blocksOf = (doc: FlowDocumentIR): BlockNode[] => doc.sections.flatMap((s) => [...s.blocks]);
const paragraphs = (doc: FlowDocumentIR): ParagraphBlock[] => blocksOf(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
const firstTable = (doc: FlowDocumentIR): TableBlock => {
  const t = blocksOf(doc).find((b): b is TableBlock => b.kind === 'table');
  if (!t) throw new Error('no table');
  return t;
};
const textRuns = (p: ParagraphBlock | undefined): TextRunNode[] => (p?.children ?? []).filter((n): n is TextRunNode => n.kind === 'text');
const textOf = (p: ParagraphBlock | undefined): string => textRuns(p).map((r) => r.text).join('');
const linksOf = (nodes: readonly InlineNode[]): HyperlinkNode[] => nodes.filter((n): n is HyperlinkNode => n.kind === 'hyperlink');
const para = (text: string, pPr = '', rPr = ''): string =>
  `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r></w:p>`;

const normalStyle = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`;
const pStyle = (id: string, inner = '', basedOn = 'Normal'): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/>${inner}</w:style>`;

const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A complex field: begin / instr / separate / cached result / end, each in its own run. */
const complexField = (instr: string, cached: string): string =>
  `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${esc(instr)} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${
    cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`
  }<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
const simpleField = (instr: string, cached = ''): string =>
  `<w:p><w:fldSimple w:instr=" ${esc(instr).replace(/"/g, '&quot;')} ">${cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`}</w:fldSimple></w:p>`;

// ===========================================================================
// 1. §17.9.10 w:lvl/w:pStyle: style → list level binding
// ===========================================================================

describe('Round 5 §17.9.10: w:lvl/w:pStyle numbering-level binding', () => {
  const level = (ilvl: number, fmt: string, text: string, style?: string): string =>
    `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/>${style === undefined ? '' : `<w:pStyle w:val="${style}"/>`}<w:lvlText w:val="${text}"/></w:lvl>`;
  const multilevel =
    `<w:abstractNum w:abstractNumId="7">${level(0, 'decimal', '%1.', 'Heading1')}${level(1, 'decimal', '%1.%2.', 'Heading2')}${level(2, 'decimal', '%1.%2.%3.', 'Heading3')}</w:abstractNum>` +
    `<w:num w:numId="4"><w:abstractNumId w:val="7"/></w:num>`;
  const styles =
    normalStyle +
    pStyle('Heading1') +
    pStyle('Heading2') +
    pStyle('Heading3') +
    pStyle('SubHeading', '', 'Heading2') +
    pStyle('Plain');
  const markers = (body: string, numbering = multilevel): Array<string | undefined> =>
    paragraphs(parse({ styles, numbering, body })).map((p) => p.list?.markerText);

  it('numbers style-bound headings with no numPr anywhere (1., 1.1., 1.1.1., 2.)', () => {
    const body =
      para('A', '<w:pStyle w:val="Heading1"/>') +
      para('B', '<w:pStyle w:val="Heading2"/>') +
      para('C', '<w:pStyle w:val="Heading3"/>') +
      para('D', '<w:pStyle w:val="Heading2"/>') +
      para('E', '<w:pStyle w:val="Heading1"/>');
    expect(markers(body)).toEqual(['1.', '1.1.', '1.1.1.', '1.2.', '2.']);
  });

  it('reports the bound level on the list meta', () => {
    const doc = parse({ styles, numbering: multilevel, body: para('A', '<w:pStyle w:val="Heading1"/>') + para('B', '<w:pStyle w:val="Heading3"/>') });
    expect(paragraphs(doc).map((p) => [p.list?.level, p.list?.ordered])).toEqual([[0, true], [2, true]]);
  });

  it('walks the basedOn chain: a style derived from a bound style inherits the binding', () => {
    expect(markers(para('A', '<w:pStyle w:val="Heading1"/>') + para('B', '<w:pStyle w:val="SubHeading"/>'))).toEqual(['1.', '1.1.']);
  });

  it('leaves unbound styles and unstyled paragraphs unnumbered', () => {
    expect(markers(para('A', '<w:pStyle w:val="Plain"/>') + para('B'))).toEqual([undefined, undefined]);
  });

  it('lets an explicit numId="0" suppress the style-bound numbering', () => {
    const body = para('A', '<w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>') + para('B', '<w:pStyle w:val="Heading1"/>');
    expect(markers(body)).toEqual([undefined, '1.']);
  });

  it('lets a direct numPr win over the style binding', () => {
    const numbering =
      multilevel +
      `<w:abstractNum w:abstractNumId="8">${level(0, 'upperRoman', '%1)')}</w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="8"/></w:num>`;
    const body = para('A', '<w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr>') + para('B', '<w:pStyle w:val="Heading1"/>');
    expect(markers(body, numbering)).toEqual(['I)', '1.']);
  });

  it('lets a style-level numId win over the lvl/pStyle reverse binding', () => {
    const numbering =
      multilevel +
      `<w:abstractNum w:abstractNumId="8">${level(0, 'lowerLetter', '%1)')}</w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="8"/></w:num>`;
    const styled =
      normalStyle +
      pStyle('Heading1', '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr>');
    const doc = parse({ styles: styled, numbering, body: para('A', '<w:pStyle w:val="Heading1"/>') });
    expect(paragraphs(doc)[0]?.list?.markerText).toBe('a)');
  });

  it('binds through the first w:num instantiating the abstractNum, and ignores an abstractNum no num uses', () => {
    const orphan = `<w:abstractNum w:abstractNumId="9">${level(0, 'decimal', 'X%1', 'Plain')}</w:abstractNum>`;
    expect(markers(para('A', '<w:pStyle w:val="Plain"/>'), multilevel + orphan)).toEqual([undefined]);
  });

  it('numbers the first heading from the level start value', () => {
    const numbering =
      `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="upperLetter"/><w:pStyle w:val="Heading1"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>`;
    expect(markers(para('A', '<w:pStyle w:val="Heading1"/>') + para('B', '<w:pStyle w:val="Heading1"/>'), numbering)).toEqual(['C.', 'D.']);
  });
});

// ===========================================================================
// 2. §17.3.2.20 w:lang BCP-47 language cascade
// ===========================================================================

describe('Round 5 §17.3.2.20: w:lang language cascade', () => {
  const run = (rPr: string, text = 'x', extra: Partial<Pkg> = {}): TextRunNode =>
    textRuns(paragraphs(parse({ body: para(text, '', rPr), ...extra }))[0])[0] as TextRunNode;

  it('stores a valid w:val tag as RunStyle.language', () => {
    expect(run('<w:lang w:val="en-US"/>').style.language).toBe('en-US');
    expect(run('<w:lang w:val="zh-Hant-TW"/>').style.language).toBe('zh-Hant-TW');
    expect(run('<w:lang w:val="fr"/>').style.language).toBe('fr');
  });

  it('drops malformed or hostile tags', () => {
    for (const bad of ['x-none', '', 'e', 'en_US', 'en-', '-US', 'en US', '"><script>', 'en-US-abcdefghij', '1234']) {
      expect(run(`<w:lang w:val="${bad.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"/>`).style.language).toBeUndefined();
    }
  });

  it('uses the Latin tag for Latin text even when bidi / eastAsia tags are present', () => {
    expect(run('<w:lang w:val="en-GB" w:eastAsia="ja-JP" w:bidi="ar-SA"/>', 'plain').style.language).toBe('en-GB');
  });

  it('selects the complex-script tag for Arabic and Hebrew text, falling back to the default tag', () => {
    expect(run('<w:lang w:val="en-US" w:bidi="ar-SA"/>', 'مرحبا').style.language).toBe('ar-SA');
    expect(run('<w:lang w:val="en-US" w:bidi="he-IL"/>', 'שלום').style.language).toBe('he-IL');
    expect(run('<w:lang w:val="en-US"/>', 'مرحبا').style.language).toBe('en-US');
  });

  it('selects the complex-script tag on a w:rtl run', () => {
    expect(run('<w:rtl/><w:lang w:val="en-US" w:bidi="ur-PK"/>', 'abc').style.language).toBe('ur-PK');
    expect(run('<w:rtl/><w:lang w:val="en-US"/>', 'abc').style.language).toBe('en-US');
  });

  it('selects the East Asian tag for CJK text', () => {
    expect(run('<w:lang w:val="en-US" w:eastAsia="ja-JP"/>', '日本語').style.language).toBe('ja-JP');
    expect(run('<w:lang w:val="en-US" w:eastAsia="x-none"/>', '日本語').style.language).toBe('en-US');
  });

  it('cascades docDefaults → paragraph style → character style → direct rPr', () => {
    const styles =
      `<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault></w:docDefaults>` +
      normalStyle +
      pStyle('French', '<w:rPr><w:lang w:val="fr-FR"/></w:rPr>') +
      `<w:style w:type="character" w:styleId="German"><w:name w:val="German"/><w:rPr><w:lang w:val="de-DE"/></w:rPr></w:style>`;
    const body =
      para('a') +
      para('b', '<w:pStyle w:val="French"/>') +
      `<w:p><w:pPr><w:pStyle w:val="French"/></w:pPr><w:r><w:rPr><w:rStyle w:val="German"/></w:rPr><w:t>c</w:t></w:r></w:p>` +
      para('d', '<w:pStyle w:val="French"/>', '<w:lang w:val="es-ES"/>') +
      para('مرحبا');
    const langs = paragraphs(parse({ styles, body })).map((p) => textRuns(p)[0]?.style.language);
    expect(langs).toEqual(['en-US', 'fr-FR', 'de-DE', 'es-ES', 'ar-SA']);
  });

  it('cascades through a table style rPr', () => {
    const styles =
      normalStyle +
      `<w:style w:type="table" w:styleId="TL"><w:name w:val="TL"/><w:rPr><w:lang w:val="it-IT"/></w:rPr></w:style>`;
    const body = `<w:tbl><w:tblPr><w:tblStyle w:val="TL"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${para('ciao')}</w:tc></w:tr></w:tbl>`;
    const cell = firstTable(parse({ styles, body })).rows[0]?.cells[0];
    const p = cell?.blocks[0] as ParagraphBlock;
    expect(textRuns(p)[0]?.style.language).toBe('it-IT');
  });

  it('keeps adjacent runs with different languages apart and merges equal ones', () => {
    const body =
      `<w:p><w:r><w:rPr><w:lang w:val="en-US"/></w:rPr><w:t>one </w:t></w:r><w:r><w:rPr><w:lang w:val="en-US"/></w:rPr><w:t>two </w:t></w:r>` +
      `<w:r><w:rPr><w:lang w:val="fr-FR"/></w:rPr><w:t>trois</w:t></w:r></w:p>`;
    const runs = textRuns(paragraphs(parse({ body }))[0]);
    expect(runs.map((r) => [r.text, r.style.language])).toEqual([['one two ', 'en-US'], ['trois', 'fr-FR']]);
  });

  it('populates metadata.language from docDefaults when core.xml has no dc:language', () => {
    const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="pt-BR"/></w:rPr></w:rPrDefault></w:docDefaults>${normalStyle}`;
    expect(parse({ styles, body: para('x') }).metadata.language).toBe('pt-BR');
    expect(parse({ styles, core: '<dc:title>T</dc:title>', body: para('x') }).metadata.language).toBe('pt-BR');
  });

  it('prefers dc:language over the docDefaults language, and leaves it unset without either', () => {
    const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="pt-BR"/></w:rPr></w:rPrDefault></w:docDefaults>${normalStyle}`;
    expect(parse({ styles, core: '<dc:language>nl-NL</dc:language>', body: para('x') }).metadata.language).toBe('nl-NL');
    expect(parse({ styles: normalStyle, body: para('x') }).metadata.language).toBeUndefined();
  });

  it('ignores an invalid docDefaults language for metadata', () => {
    const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="x-none"/></w:rPr></w:rPrDefault></w:docDefaults>${normalStyle}`;
    expect(parse({ styles, body: para('x') }).metadata.language).toBeUndefined();
  });
});

// ===========================================================================
// 3. §17.16.22 hyperlink tooltips (w:hyperlink/@w:tooltip and HYPERLINK \o)
// ===========================================================================

describe('Round 5 §17.16.22: hyperlink tooltips', () => {
  const rels = `<Relationship Id="rIdL" Type="${R}/hyperlink" Target="https://example.org/paper" TargetMode="External"/>`;
  const links = (body: string, extra: Partial<Pkg> = {}): HyperlinkNode[] => linksOf(paragraphs(parse({ body, ...extra }))[0]?.children ?? []);

  it('reads w:hyperlink/@w:tooltip', () => {
    const body = `<w:p><w:hyperlink r:id="rIdL" w:tooltip="Open the paper"><w:r><w:t>paper</w:t></w:r></w:hyperlink></w:p>`;
    const [link] = links(body, { rels });
    expect(link?.href).toBe('https://example.org/paper');
    expect(link?.tooltip).toBe('Open the paper');
  });

  it('omits an empty w:tooltip and a missing one', () => {
    const empty = `<w:p><w:hyperlink r:id="rIdL" w:tooltip=""><w:r><w:t>p</w:t></w:r></w:hyperlink></w:p>`;
    const none = `<w:p><w:hyperlink r:id="rIdL"><w:r><w:t>p</w:t></w:r></w:hyperlink></w:p>`;
    expect(links(empty, { rels })[0]).toBeDefined();
    expect('tooltip' in (links(empty, { rels })[0] as object)).toBe(false);
    expect('tooltip' in (links(none, { rels })[0] as object)).toBe(false);
  });

  it('reads a bookmark hyperlink tooltip', () => {
    const body = `<w:p><w:hyperlink w:anchor="intro" w:tooltip="Jump to intro"><w:r><w:t>intro</w:t></w:r></w:hyperlink></w:p>`;
    expect(links(body)[0]).toMatchObject({ href: '#intro', external: false, tooltip: 'Jump to intro' });
  });

  it('reads \\o "Tooltip text" from a complex HYPERLINK field', () => {
    const [link] = links(complexField('HYPERLINK "https://example.org/a" \\o "A quoted tip"', 'click'));
    expect(link).toMatchObject({ href: 'https://example.org/a', external: true, tooltip: 'A quoted tip' });
  });

  it('reads an unquoted \\o Tooltip argument', () => {
    expect(links(complexField('HYPERLINK "https://example.org/a" \\o Tip', 'click'))[0]?.tooltip).toBe('Tip');
  });

  it('keeps \\l bookmark links and their tooltip, whichever switch order is used', () => {
    expect(links(complexField('HYPERLINK \\l "chap1" \\o "Chapter one"', 'c1'))[0]).toMatchObject({ href: '#chap1', tooltip: 'Chapter one' });
    expect(links(complexField('HYPERLINK \\o "Chapter two" \\l "chap2"', 'c2'))[0]).toMatchObject({ href: '#chap2', tooltip: 'Chapter two' });
  });

  it('does not take the tooltip text for the target', () => {
    expect(links(complexField('HYPERLINK \\o "tip" "https://example.org/x"', 'x'))[0]).toMatchObject({ href: 'https://example.org/x', tooltip: 'tip' });
  });

  it('reads \\o from a w:fldSimple HYPERLINK', () => {
    expect(links(simpleField('HYPERLINK "mailto:a@example.org" \\o "Write to A"', 'mail'))[0]).toMatchObject({ href: 'mailto:a@example.org', tooltip: 'Write to A' });
  });

  it('emits no tooltip when \\o is absent or empty', () => {
    expect('tooltip' in (links(complexField('HYPERLINK "https://example.org/a"', 'x'))[0] as object)).toBe(false);
    expect('tooltip' in (links(complexField('HYPERLINK "https://example.org/a" \\o ""', 'x'))[0] as object)).toBe(false);
  });

  it('never creates a link (or leaks its tooltip) for an unsafe target', () => {
    for (const target of ['javascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<b>x</b>']) {
      const doc = parse({ body: complexField(`HYPERLINK "${target}" \\o "tip"`, 'visible') });
      expect(linksOf(paragraphs(doc)[0]?.children ?? [])).toEqual([]);
      expect(textOf(paragraphs(doc)[0])).toBe('visible');
    }
  });
});

// ===========================================================================
// 4. §17.4.6 w:bidiVisual and §17.13.5 row revisions
// ===========================================================================

describe('Round 5 §17.4.6: w:tblPr/w:bidiVisual', () => {
  const table = (tblPr: string, rows = '<w:tr><w:tc><w:p/></w:tc></w:tr>'): string =>
    `<w:tbl><w:tblPr>${tblPr}</w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>${rows}</w:tbl>`;
  const tblStyle = (id: string, tblPr: string, basedOn?: string): string =>
    `<w:style w:type="table" w:styleId="${id}"><w:name w:val="${id}"/>${basedOn === undefined ? '' : `<w:basedOn w:val="${basedOn}"/>`}<w:tblPr>${tblPr}</w:tblPr></w:style>`;

  it('sets bidiVisual for a bare <w:bidiVisual/> and for val=1/true', () => {
    expect(firstTable(parse({ body: table('<w:bidiVisual/>') })).bidiVisual).toBe(true);
    expect(firstTable(parse({ body: table('<w:bidiVisual w:val="1"/>') })).bidiVisual).toBe(true);
    expect(firstTable(parse({ body: table('<w:bidiVisual w:val="true"/>') })).bidiVisual).toBe(true);
  });

  it('omits bidiVisual when absent or switched off', () => {
    expect(firstTable(parse({ body: table('') })).bidiVisual).toBeUndefined();
    expect(firstTable(parse({ body: table('<w:bidiVisual w:val="0"/>') })).bidiVisual).toBeUndefined();
    expect(firstTable(parse({ body: table('<w:bidiVisual w:val="false"/>') })).bidiVisual).toBeUndefined();
  });

  it('inherits bidiVisual from the table style (including basedOn) and lets direct formatting override it', () => {
    const styles = normalStyle + tblStyle('RtlBase', '<w:bidiVisual/>') + tblStyle('RtlDerived', '', 'RtlBase') + tblStyle('LtrDerived', '<w:bidiVisual w:val="0"/>', 'RtlBase');
    expect(firstTable(parse({ styles, body: table('<w:tblStyle w:val="RtlBase"/>') })).bidiVisual).toBe(true);
    expect(firstTable(parse({ styles, body: table('<w:tblStyle w:val="RtlDerived"/>') })).bidiVisual).toBe(true);
    expect(firstTable(parse({ styles, body: table('<w:tblStyle w:val="LtrDerived"/>') })).bidiVisual).toBeUndefined();
    expect(firstTable(parse({ styles, body: table('<w:tblStyle w:val="RtlBase"/><w:bidiVisual w:val="0"/>') })).bidiVisual).toBeUndefined();
    expect(firstTable(parse({ styles, body: table('<w:tblStyle w:val="LtrDerived"/><w:bidiVisual/>') })).bidiVisual).toBe(true);
  });
});

describe('Round 5 §17.13.5: w:trPr/w:ins and w:trPr/w:del row revisions', () => {
  const rows = (...trPrs: string[]): string =>
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>${trPrs.map((t) => `<w:tr>${t === '' ? '' : `<w:trPr>${t}</w:trPr>`}<w:tc><w:p/></w:tc></w:tr>`).join('')}</w:tbl>`;

  it('maps trPr/ins and trPr/del to TableRow.revision with author and date', () => {
    const t = firstTable(
      parse({
        body: rows(
          '<w:ins w:id="1" w:author="Ada" w:date="2026-01-02T03:04:05Z"/>',
          '<w:del w:id="2" w:author="Bob" w:date="2026-02-03T00:00:00Z"/>',
          '',
        ),
      }),
    );
    expect(t.rows[0]?.revision).toEqual({ kind: 'ins', author: 'Ada', date: '2026-01-02T03:04:05Z' });
    expect(t.rows[1]?.revision).toEqual({ kind: 'del', author: 'Bob', date: '2026-02-03T00:00:00Z' });
    expect(t.rows[2]?.revision).toBeUndefined();
  });

  it('omits missing or blank author / date', () => {
    const t = firstTable(parse({ body: rows('<w:ins w:id="1"/>', '<w:del w:id="2" w:author="" w:date=" "/>') }));
    expect(t.rows[0]?.revision).toEqual({ kind: 'ins' });
    expect(t.rows[1]?.revision).toEqual({ kind: 'del' });
  });

  it('coexists with the other row properties', () => {
    const t = firstTable(parse({ body: rows('<w:cantSplit/><w:trHeight w:val="400" w:hRule="exact"/><w:ins w:author="Ada"/>') }));
    expect(t.rows[0]).toMatchObject({ cantSplit: true, heightPt: 20, heightRule: 'exact', revision: { kind: 'ins', author: 'Ada' } });
  });
});

// ===========================================================================
// 5. §17.6.22 w:sectPr/w:type and §17.6.7 w:lnNumType
// ===========================================================================

describe('Round 5 §17.6.22: w:sectPr/w:type', () => {
  const setup = (inner: string) => parse({ body: para('x'), sectPr: DEFAULT_SECT + inner }).sections[0]?.pageSetup;

  it('maps each section break type', () => {
    for (const type of ['nextPage', 'continuous', 'nextColumn', 'evenPage', 'oddPage'] as const) {
      expect(setup(`<w:type w:val="${type}"/>`)?.sectionType).toBe(type);
    }
  });

  it('keeps continuous: true only for continuous breaks', () => {
    expect(setup('<w:type w:val="continuous"/>')?.continuous).toBe(true);
    expect(setup('<w:type w:val="oddPage"/>')?.continuous).toBeUndefined();
    expect(setup('<w:type w:val="nextPage"/>')?.continuous).toBeUndefined();
  });

  it('ignores an absent or unknown type', () => {
    expect(setup('')?.sectionType).toBeUndefined();
    expect(setup('<w:type w:val="bogus"/>')?.sectionType).toBeUndefined();
    expect(setup('<w:type/>')?.sectionType).toBeUndefined();
  });

  it('applies per section for mid-document section breaks', () => {
    const body =
      `<w:p><w:pPr><w:sectPr><w:type w:val="evenPage"/>${DEFAULT_SECT}</w:sectPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>` + para('two');
    const doc = parse({ body, sectPr: DEFAULT_SECT + '<w:type w:val="continuous"/>' });
    expect(doc.sections.map((s) => s.pageSetup.sectionType)).toEqual(['evenPage', 'continuous']);
  });
});

describe('Round 5 §17.6.7: w:sectPr/w:lnNumType', () => {
  const lines = (attrs: string) => parse({ body: para('x'), sectPr: DEFAULT_SECT + `<w:lnNumType ${attrs}/>` }).sections[0]?.pageSetup.lineNumbering;

  it('parses countBy, start and restart', () => {
    expect(lines('w:countBy="5" w:start="10" w:restart="continuous"')).toEqual({ countBy: 5, start: 10, restart: 'continuous' });
    expect(lines('w:countBy="2" w:restart="newSection"')).toEqual({ countBy: 2, start: 1, restart: 'newSection' });
  });

  it('applies the defaults (countBy 1, start 1, restart newPage)', () => {
    expect(lines('')).toEqual({ countBy: 1, start: 1, restart: 'newPage' });
    expect(lines('w:restart="newPage"')).toEqual({ countBy: 1, start: 1, restart: 'newPage' });
  });

  it('accepts a zero start but replaces invalid countBy / start / restart with the defaults', () => {
    expect(lines('w:start="0"')?.start).toBe(0);
    expect(lines('w:countBy="0"')?.countBy).toBe(1);
    expect(lines('w:countBy="-3"')?.countBy).toBe(1);
    expect(lines('w:countBy="abc"')?.countBy).toBe(1);
    expect(lines('w:start="-4"')?.start).toBe(1);
    expect(lines('w:restart="sometimes"')?.restart).toBe('newPage');
  });

  it('omits lineNumbering when there is no lnNumType', () => {
    expect(parse({ body: para('x') }).sections[0]?.pageSetup.lineNumbering).toBeUndefined();
  });
});

// ===========================================================================
// 6. §17.3.1.2 border @w:space / @w:shadow
// ===========================================================================

describe('Round 5 §17.3.1.2: border w:space and w:shadow', () => {
  const pBdr = (top: string) => paragraphs(parse({ body: para('x', `<w:pBdr><w:top w:val="single" w:sz="8" ${top}/></w:pBdr>`) }))[0]?.style.borders?.top;

  it('parses w:space as whole points', () => {
    expect(pBdr('w:space="4"')?.spacePt).toBe(4);
    expect(pBdr('w:space="31"')?.spacePt).toBe(31);
  });

  it('clamps w:space into 0..31 and omits 0 / absent / non-numeric', () => {
    expect(pBdr('w:space="64"')?.spacePt).toBe(31);
    expect(pBdr('w:space="0"')?.spacePt).toBeUndefined();
    expect(pBdr('w:space="-3"')?.spacePt).toBeUndefined();
    expect(pBdr('')?.spacePt).toBeUndefined();
    expect(pBdr('w:space="wide"')?.spacePt).toBeUndefined();
  });

  it('parses the w:shadow toggle and omits it when false', () => {
    expect(pBdr('w:shadow="1"')?.shadow).toBe(true);
    expect(pBdr('w:shadow="true"')?.shadow).toBe(true);
    expect(pBdr('w:shadow="on"')?.shadow).toBe(true);
    expect(pBdr('w:shadow="0"')?.shadow).toBeUndefined();
    expect(pBdr('w:shadow="false"')?.shadow).toBeUndefined();
    expect(pBdr('')?.shadow).toBeUndefined();
  });

  it('leaves existing edge fields untouched', () => {
    expect(pBdr('w:space="2" w:shadow="1" w:color="FF0000"')).toEqual({ style: 'single', widthPt: 1, color: '#ff0000', spacePt: 2, shadow: true });
    expect(pBdr('w:color="FF0000"')).toEqual({ style: 'single', widthPt: 1, color: '#ff0000' });
  });

  it('applies to tcBorders / tblBorders edges', () => {
    const body =
      `<w:tbl><w:tblPr><w:tblBorders><w:left w:val="single" w:sz="4" w:space="3"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:tcPr><w:tcBorders><w:top w:val="single" w:sz="4" w:space="5" w:shadow="1"/></w:tcBorders></w:tcPr><w:p/></w:tc></w:tr></w:tbl>`;
    const cell = firstTable(parse({ body })).rows[0]?.cells[0];
    expect(cell?.borders?.top).toMatchObject({ spacePt: 5, shadow: true });
    expect(cell?.borders?.left).toMatchObject({ spacePt: 3 });
    expect(cell?.borders?.left?.shadow).toBeUndefined();
  });

  it('applies to page borders and run borders', () => {
    const page = parse({ body: para('x'), sectPr: DEFAULT_SECT + `<w:pgBorders w:offsetFrom="page"><w:top w:val="single" w:sz="8" w:space="24"/></w:pgBorders>` });
    expect(page.sections[0]?.pageSetup.pageBorders?.top?.spacePt).toBe(24);
    const run = textRuns(paragraphs(parse({ body: para('x', '', '<w:bdr w:val="single" w:sz="4" w:space="1" w:shadow="1"/>') }))[0])[0];
    expect(run?.style.border).toMatchObject({ spacePt: 1, shadow: true });
  });

  it('does not merge adjacent runs whose borders differ only in space / shadow', () => {
    const body =
      `<w:p><w:r><w:rPr><w:bdr w:val="single" w:sz="4" w:space="1"/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:bdr w:val="single" w:sz="4" w:space="2"/></w:rPr><w:t>b</w:t></w:r>` +
      `<w:r><w:rPr><w:bdr w:val="single" w:sz="4" w:space="2" w:shadow="1"/></w:rPr><w:t>c</w:t></w:r><w:r><w:rPr><w:bdr w:val="single" w:sz="4" w:space="2" w:shadow="1"/></w:rPr><w:t>d</w:t></w:r></w:p>`;
    expect(textRuns(paragraphs(parse({ body }))[0]).map((r) => r.text)).toEqual(['a', 'b', 'cd']);
  });
});

// ===========================================================================
// 7. §17.16.5 SYMBOL and IF field evaluation
// ===========================================================================

describe('Round 5 §17.16.5.62: SYMBOL fields', () => {
  const sym = (instr: string, cached = ''): string => textOf(paragraphs(parse({ body: complexField(instr, cached) }))[0]);

  it('decodes decimal and 0x hex Unicode code points', () => {
    expect(sym('SYMBOL 65')).toBe('A');
    expect(sym('SYMBOL 0x41')).toBe('A');
    expect(sym('SYMBOL 0x3B1')).toBe('α');
    expect(sym('SYMBOL 8364')).toBe('€');
    expect(sym('SYMBOL 128512')).toBe('😀');
  });

  it('maps Symbol / Wingdings codes through symbolText', () => {
    expect(sym('SYMBOL 97 \\f "Symbol"')).toBe('α');
    expect(sym('SYMBOL 0xB7 \\f "Symbol" \\s 12')).toBe('•');
    expect(sym('SYMBOL 252 \\f "Wingdings"')).toBe('✓');
    expect(sym('SYMBOL 61623 \\f "Symbol"')).toBe('•'); // 0xF0B7 private-use form
  });

  it('treats other fonts as plain code points', () => {
    expect(sym('SYMBOL 97 \\f "Arial"')).toBe('a');
  });

  it('rejects control characters, surrogates and out-of-range codes', () => {
    for (const bad of ['0', '9', '10', '31', '127', '0x85', '0xD800', '0xDFFF', '1114112', '99999999999', 'abc', '-5']) {
      expect(sym(`SYMBOL ${bad}`)).toBe('');
    }
  });

  it('keeps Word’s cached result when there is one', () => {
    expect(sym('SYMBOL 65', 'Z')).toBe('Z');
  });

  it('works for w:fldSimple too', () => {
    expect(textOf(paragraphs(parse({ body: simpleField('SYMBOL 0xA9') }))[0])).toBe('©');
  });
});

describe('Round 5 §17.16.5.28: IF fields', () => {
  const iff = (instr: string, cached = ''): string => textOf(paragraphs(parse({ body: complexField(instr, cached) }))[0]);

  it('compares numerically when both sides are numbers', () => {
    expect(iff('IF 10 > 9 "yes" "no"')).toBe('yes');
    expect(iff('IF 10 < 9 "yes" "no"')).toBe('no');
    expect(iff('IF 2.50 = 2.5 "same" "diff"')).toBe('same');
    expect(iff('IF 1e2 >= 100 "ge" "lt"')).toBe('ge');
    expect(iff('IF -1 <= -1 "le" "gt"')).toBe('le');
    expect(iff('IF 3 <> 4 "ne" "eq"')).toBe('ne');
    expect(iff('IF 3 != 3 "ne" "eq"')).toBe('eq');
    expect(iff('IF 3 == 3 "eq" "ne"')).toBe('eq');
  });

  it('compares lexically otherwise', () => {
    expect(iff('IF "10" < "9a" "lex" "num"')).toBe('lex');
    expect(iff('IF apple < banana "ab" "ba"')).toBe('ab');
    expect(iff('IF "foo bar" = "foo bar" "same" "diff"')).toBe('same');
    expect(iff('IF abc = ABC "same" "diff"')).toBe('diff');
    expect(iff('IF 5 = five "same" "diff"')).toBe('diff');
  });

  it('yields an empty result when the false branch is omitted', () => {
    expect(iff('IF 1 > 2 "yes"')).toBe('');
    expect(iff('IF 2 > 1 "yes"')).toBe('yes');
  });

  it('ignores trailing format switches', () => {
    expect(iff('IF 2 > 1 "yes" "no" \\* MERGEFORMAT')).toBe('yes');
  });

  it('leaves malformed instructions alone and keeps cached results', () => {
    expect(iff('IF 1 ?? 2 "a" "b"')).toBe('');
    expect(iff('IF 1 > 2')).toBe('');
    expect(iff('IF')).toBe('');
    expect(iff('IF 1 > 2 "a" "b"', 'cached')).toBe('cached');
  });

  it('works for w:fldSimple too', () => {
    expect(textOf(paragraphs(parse({ body: simpleField('IF 2 > 1 "yes" "no"') }))[0])).toBe('yes');
  });
});
