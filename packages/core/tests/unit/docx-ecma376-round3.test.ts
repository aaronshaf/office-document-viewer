import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type ParagraphBlock,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';
import { parseRunProps, resolveRunStyle, parseStyles } from '../../src/formats/docx/styles.js';
import { parseXml } from '../../src/xml/parser.js';

// ---------------------------------------------------------------------------
// Minimal package builder
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

interface Pkg {
  readonly body: string;
  readonly styles?: string;
  readonly settings?: string;
  /** Inner XML of `docProps/core.xml` (Dublin Core / core-properties elements). */
  readonly core?: string;
}

function makeDocx(pkg: Pkg): Uint8Array {
  const overrides = [`<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`];
  const rels: string[] = [];
  const parts: Record<string, Uint8Array> = {};
  const add = (name: string, type: string, target: string, ct: string, inner: string): void => {
    overrides.push(`<Override PartName="/${name}" ContentType="${ct}"/>`);
    rels.push(`<Relationship Id="rId${rels.length + 1}" Type="${R}/${type}" Target="${target}"/>`);
    parts[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${type} xmlns:w="${W}" xmlns:r="${R}">${inner}</w:${type}>`);
  };
  if (pkg.styles !== undefined) add('word/styles.xml', 'styles', 'styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml', pkg.styles);
  if (pkg.settings !== undefined) add('word/settings.xml', 'settings', 'settings.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml', pkg.settings);
  const rootRels = [`<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>`];
  if (pkg.core !== undefined) {
    overrides.push(`<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`);
    rootRels.push(`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`);
    parts['docProps/core.xml'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">${pkg.core}</cp:coreProperties>`,
    );
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${pkg.body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${rootRels.join('')}</Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${rels.join('')}</Relationships>`),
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
const para = (text: string, pPr = '', rPr = ''): string =>
  `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r></w:p>`;
const rPrOf = (xml: string) => {
  const root = parseXml(`<w:rPr xmlns:w="${W}">${xml}</w:rPr>`, 'x.xml');
  return parseRunProps(root, undefined);
};

const stylesXml = (inner: string, defaults = ''): string => `${defaults}${inner}`;

/** A complex field: begin / instr / separate / cached result / end, each in its own run. */
const complexField = (instr: string, cached: string): string =>
  `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${
    cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`
  }<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
const simpleField = (instr: string, cached = ''): string =>
  `<w:p><w:fldSimple w:instr=" ${instr} ">${cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`}</w:fldSimple></w:p>`;

// ===========================================================================
// 1. §17.3.2.35 character spacing
// ===========================================================================

describe('Round 3 §17.3.2.35: w:spacing (character letter-spacing)', () => {
  it('parses signed twips into pt', () => {
    expect(rPrOf('<w:spacing w:val="40"/>').letterSpacingPt).toBe(2);
    expect(rPrOf('<w:spacing w:val="-20"/>').letterSpacingPt).toBe(-1);
    expect(rPrOf('<w:spacing w:val="0"/>').letterSpacingPt).toBe(0);
  });

  it('clamps to -10..100 pt', () => {
    expect(rPrOf('<w:spacing w:val="-9999"/>').letterSpacingPt).toBe(-10);
    expect(rPrOf('<w:spacing w:val="999999"/>').letterSpacingPt).toBe(100);
  });

  it('is absent when the element or attribute is missing', () => {
    expect(rPrOf('<w:b/>').letterSpacingPt).toBeUndefined();
    expect(rPrOf('<w:spacing/>').letterSpacingPt).toBeUndefined();
  });

  it('cascades docDefaults → paragraph style → character style → direct rPr', () => {
    const doc = parse({
      styles: stylesXml(
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
         <w:style w:type="paragraph" w:styleId="Spaced"><w:name w:val="Spaced"/><w:basedOn w:val="Normal"/><w:rPr><w:spacing w:val="60"/></w:rPr></w:style>
         <w:style w:type="character" w:styleId="Tight"><w:name w:val="Tight"/><w:rPr><w:spacing w:val="-30"/></w:rPr></w:style>`,
        `<w:docDefaults><w:rPrDefault><w:rPr><w:spacing w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>`,
      ),
      body: [
        para('default', '<w:pStyle w:val="Normal"/>'),
        para('pstyle', '<w:pStyle w:val="Spaced"/>'),
        `<w:p><w:pPr><w:pStyle w:val="Spaced"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Tight"/></w:rPr><w:t>cstyle</w:t></w:r></w:p>`,
        para('direct', '<w:pStyle w:val="Spaced"/>', '<w:rStyle w:val="Tight"/><w:spacing w:val="100"/>'),
        para('cancel', '<w:pStyle w:val="Spaced"/>', '<w:spacing w:val="0"/>'),
      ].join(''),
    });
    const [def, ps, cs, direct, cancel] = paragraphs(doc).map((p) => textRuns(p)[0]?.style.letterSpacingPt);
    expect(def).toBe(1);
    expect(ps).toBe(3);
    expect(cs).toBe(-1.5);
    expect(direct).toBe(5);
    expect(cancel).toBeUndefined();
  });

  it('does not merge adjacent runs whose letter-spacing differs', () => {
    const doc = parse({
      body: `<w:p><w:r><w:rPr><w:spacing w:val="40"/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:spacing w:val="-20"/></w:rPr><w:t>b</w:t></w:r></w:p>`,
    });
    const runs = textRuns(paragraphs(doc)[0]);
    expect(runs.map((r) => [r.text, r.style.letterSpacingPt])).toEqual([
      ['a', 2],
      ['b', -1],
    ]);
  });

  it('cascades through a table style', () => {
    const doc = parse({
      styles: stylesXml(`<w:style w:type="table" w:styleId="Wide"><w:name w:val="Wide"/><w:rPr><w:spacing w:val="40"/></w:rPr></w:style>`),
      body: `<w:tbl><w:tblPr><w:tblStyle w:val="Wide"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${para('cell')}</w:tc></w:tr></w:tbl>`,
    });
    const cellPara = firstTable(doc).rows[0]?.cells[0]?.blocks[0] as ParagraphBlock;
    expect(textRuns(cellPara)[0]?.style.letterSpacingPt).toBe(2);
  });
});

// ===========================================================================
// 2. §17.3.2.40 underline styles and colour
// ===========================================================================

describe('Round 3 §17.3.2.40: w:u styles and @w:color', () => {
  const underlineOf = (val: string): string | undefined => {
    const run = rPrOf(`<w:u w:val="${val}"/>`);
    return run.underline;
  };

  it.each([
    ['single', 'single'],
    ['words', 'single'],
    ['thick', 'single'],
    ['double', 'double'],
    ['dotted', 'dotted'],
    ['dottedHeavy', 'dotted'],
    ['dash', 'dashed'],
    ['dashedHeavy', 'dashed'],
    ['dashLong', 'dashed'],
    ['dashLongHeavy', 'dashed'],
    ['dotDash', 'dashed'],
    ['dashDotHeavy', 'dashed'],
    ['dotDotDash', 'dashed'],
    ['dashDotDotHeavy', 'dashed'],
    ['wave', 'wave'],
    ['wavyHeavy', 'wave'],
    ['wavyDouble', 'wave'],
    ['none', 'none'],
    ['someFutureStyle', 'single'],
  ])('maps ST_Underline %s → %s', (val, expected) => {
    expect(underlineOf(val)).toBe(expected);
  });

  it('treats a bare <w:u/> as a single underline', () => {
    expect(rPrOf('<w:u/>').underline).toBe('single');
  });

  it('parses @w:color into a sanitised #rrggbb underlineColor (preserving auto until toRunStyle)', () => {
    expect(rPrOf('<w:u w:val="wave" w:color="FF0000"/>').underlineColor).toBe('#ff0000');
    expect(rPrOf('<w:u w:val="single" w:color="auto"/>').underlineColor).toBe('auto');
    expect(rPrOf('<w:u w:val="single" w:color="not-a-color"/>').underlineColor).toBeUndefined();
  });

  it('resolves themeColor / themeShade on w:u', () => {
    const themed = parse({ body: para('x', '', '<w:u w:val="single" w:color="123456" w:themeColor="accent1"/>') });
    // No theme part: the explicit `w:color` is the fallback.
    expect(textRuns(paragraphs(themed)[0])[0]?.style.underlineColor).toBe('#123456');
  });

  it('cascades underline style and colour, and drops the colour when the underline is turned off', () => {
    const doc = parse({
      styles: stylesXml(
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
         <w:style w:type="character" w:styleId="Link"><w:name w:val="Link"/><w:rPr><w:u w:val="dashDotHeavy" w:color="0000FF"/></w:rPr></w:style>`,
      ),
      body: [
        `<w:p><w:r><w:rPr><w:rStyle w:val="Link"/></w:rPr><w:t>inherited</w:t></w:r></w:p>`,
        `<w:p><w:r><w:rPr><w:rStyle w:val="Link"/><w:u w:val="wavyHeavy" w:color="00FF00"/></w:rPr><w:t>override</w:t></w:r></w:p>`,
        `<w:p><w:r><w:rPr><w:rStyle w:val="Link"/><w:u w:val="none"/></w:rPr><w:t>off</w:t></w:r></w:p>`,
        `<w:p><w:r><w:rPr><w:rStyle w:val="Link"/><w:u w:val="double"/></w:rPr><w:t>keepcolor</w:t></w:r></w:p>`,
      ].join(''),
    });
    const styles = paragraphs(doc).map((p) => textRuns(p)[0]?.style);
    expect(styles[0]).toMatchObject({ underline: 'dashed', underlineColor: '#0000ff' });
    expect(styles[1]).toMatchObject({ underline: 'wave', underlineColor: '#00ff00' });
    expect(styles[2]?.underline).toBeUndefined();
    expect(styles[2]?.underlineColor).toBeUndefined();
    expect(styles[3]).toMatchObject({ underline: 'double', underlineColor: '#0000ff' });
  });

  it('does not merge adjacent runs with different underline colours', () => {
    const doc = parse({
      body: `<w:p><w:r><w:rPr><w:u w:val="single" w:color="FF0000"/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:u w:val="single" w:color="0000FF"/></w:rPr><w:t>b</w:t></w:r></w:p>`,
    });
    expect(textRuns(paragraphs(doc)[0])).toHaveLength(2);
  });
});

// ===========================================================================
// 3. §17.3.2.36 specVanish & §17.3.1.20 outlineLvl="9"
// ===========================================================================

describe('Round 3 §17.3.2.36: w:specVanish', () => {
  it('hides a run exactly like w:vanish', () => {
    expect(rPrOf('<w:specVanish/>').hidden).toBe('on');
    expect(rPrOf('<w:specVanish w:val="0"/>').hidden).toBe('off');
    expect(rPrOf('<w:vanish/><w:specVanish w:val="0"/>').hidden).toBe('on');
  });

  it('keeps hidden style-separator runs out of the visible text', () => {
    const doc = parse({
      body: `<w:p><w:r><w:t>Visible</w:t></w:r><w:r><w:rPr><w:specVanish/></w:rPr><w:t>LEAK</w:t></w:r><w:r><w:t> text</w:t></w:r></w:p>`,
    });
    expect(textOf(paragraphs(doc)[0])).toBe('Visible text');
  });

  it('can be inherited from a style and cancelled by direct formatting', () => {
    const doc = parse({
      styles: stylesXml(`<w:style w:type="character" w:styleId="Sep"><w:name w:val="Sep"/><w:rPr><w:specVanish/></w:rPr></w:style>`),
      body: `<w:p><w:r><w:t>a</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Sep"/></w:rPr><w:t>HIDDEN</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Sep"/><w:specVanish w:val="0"/></w:rPr><w:t>shown</w:t></w:r></w:p>`,
    });
    expect(textOf(paragraphs(doc)[0])).toBe('ashown');
  });

  it('resolves through resolveRunStyle', () => {
    const sheet = parseStyles(`<w:styles xmlns:w="${W}"><w:style w:type="character" w:styleId="Sep"><w:rPr><w:specVanish/></w:rPr></w:style></w:styles>`, undefined);
    expect(resolveRunStyle(sheet, { characterStyleId: 'Sep' }).hidden).toBe(true);
  });
});

describe('Round 3 §17.3.1.20: w:outlineLvl → heading level', () => {
  const headingStyles = stylesXml(
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
     <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
     <w:style w:type="paragraph" w:styleId="BodyFromH1"><w:name w:val="Body From H1"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>
     <w:style w:type="paragraph" w:styleId="PlainFromH1"><w:name w:val="Plain From H1"/><w:basedOn w:val="Heading1"/></w:style>
     <w:style w:type="paragraph" w:styleId="Deep"><w:name w:val="Deep"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="7"/></w:pPr></w:style>`,
  );
  const headingOf = (pPr: string): number | undefined => paragraphs(parse({ styles: headingStyles, body: para('t', pPr) }))[0]?.headingLevel;

  it.each([
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 4],
    [4, 5],
    [5, 6],
    [6, 6],
    [7, 6],
    [8, 6],
  ])('direct outlineLvl %i → h%i', (lvl, expected) => {
    expect(headingOf(`<w:outlineLvl w:val="${lvl}"/>`)).toBe(expected);
  });

  it('outlineLvl 9 is body text', () => {
    expect(headingOf('<w:outlineLvl w:val="9"/>')).toBeUndefined();
  });

  it('outlineLvl 9 on a style derived from Heading1 clears the inherited heading', () => {
    expect(headingOf('<w:pStyle w:val="Heading1"/>')).toBe(1);
    expect(headingOf('<w:pStyle w:val="BodyFromH1"/>')).toBeUndefined();
    expect(headingOf('<w:pStyle w:val="PlainFromH1"/>')).toBe(1);
  });

  it('direct outlineLvl 9 clears a Heading1 paragraph', () => {
    expect(headingOf('<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="9"/>')).toBeUndefined();
  });

  it('a style outline level below h6 still maps to h6', () => {
    expect(headingOf('<w:pStyle w:val="Deep"/>')).toBe(6);
  });
});

// ===========================================================================
// 4. Pagination hints cascade
// ===========================================================================

describe('Round 3 §17.3.1.14/15/23/44: pagination hints cascade', () => {
  const paginationStyles = stylesXml(
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
     <w:style w:type="paragraph" w:styleId="Sticky"><w:name w:val="Sticky"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:pageBreakBefore/><w:widowControl w:val="0"/></w:pPr></w:style>
     <w:style w:type="paragraph" w:styleId="Loose"><w:name w:val="Loose"/><w:basedOn w:val="Sticky"/><w:pPr><w:keepNext w:val="0"/><w:keepLines w:val="false"/><w:pageBreakBefore w:val="off"/><w:widowControl/></w:pPr></w:style>`,
    `<w:docDefaults><w:pPrDefault><w:pPr><w:keepNext/><w:keepLines/><w:widowControl w:val="0"/></w:pPr></w:pPrDefault></w:docDefaults>`,
  );
  const pagOf = (pPr: string) => paragraphs(parse({ styles: paginationStyles, body: para('t', pPr) }))[0]?.pagination;

  it('docDefaults provide the base values', () => {
    expect(pagOf('<w:pStyle w:val="Normal"/>')).toEqual({ keepNext: true, keepLines: true, widowControl: false });
  });

  it('explicit val="0" overrides an inherited true from docDefaults', () => {
    expect(pagOf('<w:keepNext w:val="0"/><w:keepLines w:val="0"/>')).toEqual({ widowControl: false });
  });

  it('direct widowControl re-enables what docDefaults disabled', () => {
    expect(pagOf('<w:widowControl/>')?.widowControl).toBe(true);
  });

  it('a basedOn parent style contributes and a derived style can switch each hint off or on', () => {
    expect(pagOf('<w:pStyle w:val="Sticky"/>')).toEqual({ keepNext: true, keepLines: true, pageBreakBefore: true, widowControl: false });
    expect(pagOf('<w:pStyle w:val="Loose"/>')).toEqual({ widowControl: true });
  });

  it('direct formatting beats the style chain in both directions', () => {
    expect(pagOf('<w:pStyle w:val="Loose"/><w:keepNext/><w:pageBreakBefore/><w:widowControl w:val="0"/>')).toEqual({
      keepNext: true,
      pageBreakBefore: true,
      widowControl: false,
    });
    expect(pagOf('<w:pStyle w:val="Sticky"/><w:pageBreakBefore w:val="0"/>')?.pageBreakBefore).toBeUndefined();
  });
});

// ===========================================================================
// 5. §17.4.81 trHeight/@hRule & §17.4.29 tcPr/noWrap
// ===========================================================================

describe('Round 3 §17.4.81 / §17.4.29: row height rule and no-wrap cells', () => {
  const table = (trPr: string, tcPr: string): string =>
    `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${trPr === '' ? '' : `<w:trPr>${trPr}</w:trPr>`}<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${tcPr}</w:tcPr>${para('a')}</w:tc><w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${para('b')}</w:tc></w:tr></w:tbl>`;

  it.each(['exact', 'atLeast', 'auto'] as const)('reads hRule=%s', (rule) => {
    const row = firstTable(parse({ body: table(`<w:trHeight w:val="600" w:hRule="${rule}"/>`, '') })).rows[0];
    expect(row?.heightPt).toBe(30);
    expect(row?.heightRule).toBe(rule);
  });

  it('leaves heightRule undefined when the attribute is absent or invalid', () => {
    expect(firstTable(parse({ body: table('<w:trHeight w:val="600"/>', '') })).rows[0]?.heightRule).toBeUndefined();
    expect(firstTable(parse({ body: table('<w:trHeight w:val="600" w:hRule="bogus"/>', '') })).rows[0]?.heightRule).toBeUndefined();
    expect(firstTable(parse({ body: table('', '') })).rows[0]?.heightRule).toBeUndefined();
  });

  it('parses tcPr/noWrap as a toggle', () => {
    const on = firstTable(parse({ body: table('', '<w:noWrap/>') })).rows[0]?.cells;
    expect(on?.[0]?.noWrap).toBe(true);
    expect(on?.[1]?.noWrap).toBeUndefined();
    const explicitOn = firstTable(parse({ body: table('', '<w:noWrap w:val="1"/>') })).rows[0]?.cells[0];
    expect(explicitOn?.noWrap).toBe(true);
    const off = firstTable(parse({ body: table('', '<w:noWrap w:val="0"/>') })).rows[0]?.cells[0];
    expect(off?.noWrap).toBeUndefined();
    const offFalse = firstTable(parse({ body: table('', '<w:noWrap w:val="false"/>') })).rows[0]?.cells[0];
    expect(offFalse?.noWrap).toBeUndefined();
  });
});

// ===========================================================================
// 6. §17.15.1 settings: autoHyphenation & mirrorMargins
// ===========================================================================

describe('Round 3 §17.15.1: autoHyphenation and mirrorMargins', () => {
  const setup = (settings: string | undefined) => parse({ body: para('x'), ...(settings !== undefined ? { settings } : {}) }).sections[0]?.pageSetup;

  it('are absent without settings.xml or when the elements are missing', () => {
    expect(setup(undefined)).not.toHaveProperty('autoHyphenation');
    expect(setup('<w:zoom w:percent="100"/>')).not.toHaveProperty('mirrorMargins');
  });

  it('bare elements turn the flags on', () => {
    const ps = setup('<w:mirrorMargins/><w:autoHyphenation/>');
    expect(ps?.autoHyphenation).toBe(true);
    expect(ps?.mirrorMargins).toBe(true);
  });

  it('respects w:val toggles', () => {
    const off = setup('<w:mirrorMargins w:val="0"/><w:autoHyphenation w:val="false"/>');
    expect(off?.autoHyphenation).toBe(false);
    expect(off?.mirrorMargins).toBe(false);
    const on = setup('<w:autoHyphenation w:val="1"/>');
    expect(on?.autoHyphenation).toBe(true);
    expect(on).not.toHaveProperty('mirrorMargins');
  });

  it('propagates to every section', () => {
    const doc = parse({
      settings: '<w:autoHyphenation/><w:mirrorMargins/>',
      body: `${para('one')}<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>${para('two')}`,
    });
    expect(doc.sections.length).toBeGreaterThanOrEqual(2);
    for (const s of doc.sections) {
      expect(s.pageSetup.autoHyphenation).toBe(true);
      expect(s.pageSetup.mirrorMargins).toBe(true);
    }
  });
});

// ===========================================================================
// 7. §17.16.5 document-property and SEQ fields
// ===========================================================================

describe('Round 3 §17.16.5: TITLE / AUTHOR / SUBJECT / KEYWORDS fields', () => {
  const core =
    '<dc:title>Quantum Widgets</dc:title><dc:creator>Ada Lovelace</dc:creator><dc:subject>Physics</dc:subject><cp:keywords>qubit, widget</cp:keywords>';

  it('resolves complex fields with no cached text from docProps/core.xml', () => {
    const doc = parse({
      core,
      body: [complexField('TITLE \\* MERGEFORMAT', ''), complexField('AUTHOR', ''), complexField('SUBJECT', ''), complexField('KEYWORDS', '')].join(''),
    });
    expect(paragraphs(doc).map(textOf)).toEqual(['Quantum Widgets', 'Ada Lovelace', 'Physics', 'qubit, widget']);
  });

  it('resolves fldSimple without cached runs', () => {
    const doc = parse({ core, body: [simpleField('TITLE'), simpleField('AUTHOR \\* MERGEFORMAT'), simpleField('SUBJECT'), simpleField('KEYWORDS')].join('') });
    expect(paragraphs(doc).map(textOf)).toEqual(['Quantum Widgets', 'Ada Lovelace', 'Physics', 'qubit, widget']);
  });

  it('preserves Word’s cached text when present', () => {
    const doc = parse({ core, body: complexField('TITLE', 'Cached Title') + simpleField('AUTHOR', 'Cached Author') });
    expect(paragraphs(doc).map(textOf)).toEqual(['Cached Title', 'Cached Author']);
  });

  it('applies \\* Upper / FirstCap text-case switches', () => {
    const doc = parse({ core, body: complexField('AUTHOR \\* Upper', '') + simpleField('SUBJECT \\* Upper') + complexField('TITLE \\* FirstCap', '') });
    expect(paragraphs(doc).map(textOf)).toEqual(['ADA LOVELACE', 'PHYSICS', 'Quantum widgets']);
  });

  it('emits nothing for a missing property', () => {
    const doc = parse({ body: complexField('TITLE', '') + simpleField('KEYWORDS') });
    expect(paragraphs(doc).map(textOf)).toEqual(['', '']);
  });

  it('inherits the paragraph style for synthesised text', () => {
    const doc = parse({
      core,
      styles: stylesXml(
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
         <w:style w:type="paragraph" w:styleId="Banner"><w:name w:val="Banner"/><w:basedOn w:val="Normal"/><w:rPr><w:b/></w:rPr></w:style>`,
      ),
      body: `<w:p><w:pPr><w:pStyle w:val="Banner"/></w:pPr><w:fldSimple w:instr=" TITLE "/></w:p>`,
    });
    expect(textRuns(paragraphs(doc)[0])[0]?.style.bold).toBe(true);
  });

  it('works inside a field-bearing paragraph alongside ordinary text', () => {
    const doc = parse({
      core,
      body: `<w:p><w:r><w:t xml:space="preserve">By </w:t></w:r><w:fldSimple w:instr=" AUTHOR "/><w:r><w:t>.</w:t></w:r></w:p>`,
    });
    expect(textOf(paragraphs(doc)[0])).toBe('By Ada Lovelace.');
  });
});

describe('Round 3 §17.16.5.57: SEQ fields', () => {
  it('numbers uncached SEQ fields per identifier', () => {
    const doc = parse({
      body: [
        simpleField('SEQ Figure \\* ARABIC'),
        complexField('SEQ Figure \\* ARABIC', ''),
        simpleField('SEQ Table'),
        simpleField('SEQ Figure'),
        simpleField('SEQ Table \\* ARABIC'),
      ].join(''),
    });
    expect(paragraphs(doc).map(textOf)).toEqual(['1', '2', '1', '3', '2']);
  });

  it('treats identifiers case-insensitively', () => {
    const doc = parse({ body: simpleField('SEQ Figure') + simpleField('SEQ figure') });
    expect(paragraphs(doc).map(textOf)).toEqual(['1', '2']);
  });

  it('\\r N restarts the counter at N and continues from there', () => {
    const doc = parse({
      body: [simpleField('SEQ Equation'), simpleField('SEQ Equation \\r 5'), simpleField('SEQ Equation'), complexField('SEQ Equation \\r 1', ''), simpleField('SEQ Equation')].join(''),
    });
    expect(paragraphs(doc).map(textOf)).toEqual(['1', '5', '6', '1', '2']);
  });

  it('\\c repeats the current number without advancing', () => {
    const doc = parse({ body: [simpleField('SEQ Figure'), simpleField('SEQ Figure \\c'), simpleField('SEQ Figure \\c'), simpleField('SEQ Figure')].join('') });
    expect(paragraphs(doc).map(textOf)).toEqual(['1', '1', '1', '2']);
  });

  it('\\h hides the result but still advances the counter', () => {
    const doc = parse({ body: [simpleField('SEQ Figure \\h'), complexField('SEQ Figure \\h', ''), simpleField('SEQ Figure')].join('') });
    expect(paragraphs(doc).map(textOf)).toEqual(['', '', '3']);
  });

  it('formats as ROMAN / roman / ALPHABETIC / alphabetic / ARABIC', () => {
    const doc = parse({
      body: [
        simpleField('SEQ Equation \\* ROMAN'),
        simpleField('SEQ Equation \\* roman'),
        simpleField('SEQ Equation \\* ALPHABETIC'),
        simpleField('SEQ Equation \\* alphabetic'),
        simpleField('SEQ Equation \\* ARABIC'),
        simpleField('SEQ Equation \\r 4 \\* ROMAN'),
        simpleField('SEQ Equation \\r 26 \\* ALPHABETIC'),
        simpleField('SEQ Equation \\* ALPHABETIC'),
      ].join(''),
    });
    expect(paragraphs(doc).map(textOf)).toEqual(['I', 'ii', 'C', 'd', '5', 'IV', 'Z', 'AA']);
  });

  it('still advances for fields where Word cached visible text, keeping the cached text', () => {
    const doc = parse({
      body: [
        complexField('SEQ Figure \\* ARABIC', '1'),
        complexField('SEQ Figure \\* ARABIC', 'Fig-X'),
        complexField('SEQ Figure \\* ARABIC', ''),
        simpleField('SEQ Figure', '9'),
        simpleField('SEQ Figure'),
      ].join(''),
    });
    expect(paragraphs(doc).map(textOf)).toEqual(['1', 'Fig-X', '3', '9', '5']);
  });

  it('shares counters between the body and a caption paragraph with surrounding text', () => {
    const caption = (n: string): string =>
      `<w:p><w:r><w:t xml:space="preserve">Figure </w:t></w:r><w:fldSimple w:instr=" SEQ Figure \\* ARABIC "/>${n}<w:r><w:t>: caption</w:t></w:r></w:p>`;
    const doc = parse({ body: caption('') + caption('') });
    expect(paragraphs(doc).map(textOf)).toEqual(['Figure 1: caption', 'Figure 2: caption']);
  });

  it('ignores a SEQ field with no identifier', () => {
    const doc = parse({ body: simpleField('SEQ', 'x') });
    expect(paragraphs(doc).map(textOf)).toEqual(['x']);
  });

  it('does not leak the field instruction into the text', () => {
    const doc = parse({ body: complexField('SEQ Table \\* ARABIC', '') });
    expect(textOf(paragraphs(doc)[0])).toBe('1');
  });
});
