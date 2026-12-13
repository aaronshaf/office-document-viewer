import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type BreakNode,
  type FieldNode,
  type FlowDocumentIR,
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
const VT = 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes';
const CUSTOM_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/custom-properties';

interface Pkg {
  readonly body: string;
  readonly styles?: string;
  /** Inner XML of the final `w:sectPr` (default: Letter page + 1" margins). */
  readonly sectPr?: string;
  /** Inner XML of `docProps/core.xml`. */
  readonly core?: string;
  /** Inner XML of `docProps/custom.xml` (`<property>` elements). */
  readonly custom?: string;
  /** Where to store the custom part and how to reach it (default: `rel` at `docProps/custom.xml`). */
  readonly customMode?: 'rel' | 'fallback' | 'rel-elsewhere';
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
    docRels.push(`<Relationship Id="rId1" Type="${R}/styles" Target="styles.xml"/>`);
    parts['word/styles.xml'] = strToU8(`${xmlHead}<w:styles xmlns:w="${W}">${pkg.styles}</w:styles>`);
  }
  if (pkg.core !== undefined) {
    overrides.push(`<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`);
    rootRels.push(`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`);
    parts['docProps/core.xml'] = strToU8(
      `${xmlHead}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${pkg.core}</cp:coreProperties>`,
    );
  }
  if (pkg.custom !== undefined) {
    const mode = pkg.customMode ?? 'rel';
    const path = mode === 'rel-elsewhere' ? 'docProps/props-custom.xml' : 'docProps/custom.xml';
    overrides.push(`<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>`);
    if (mode !== 'fallback') rootRels.push(`<Relationship Id="rId3" Type="${R}/custom-properties" Target="${path}"/>`);
    parts[path] = strToU8(`${xmlHead}<Properties xmlns="${CUSTOM_NS}" xmlns:vt="${VT}">${pkg.custom}</Properties>`);
  }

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
const fieldsOf = (p: ParagraphBlock | undefined): FieldNode[] => (p?.children ?? []).filter((n): n is FieldNode => n.kind === 'field');
const breaksOf = (p: ParagraphBlock | undefined): BreakNode[] => (p?.children ?? []).filter((n): n is BreakNode => n.kind === 'break');
const para = (text: string, pPr = '', rPr = ''): string =>
  `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r></w:p>`;

const normalStyle = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`;
const pStyle = (id: string, inner: string, basedOn = 'Normal'): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/>${inner}</w:style>`;
const cStyle = (id: string, rPr: string): string => `<w:style w:type="character" w:styleId="${id}"><w:name w:val="${id}"/><w:rPr>${rPr}</w:rPr></w:style>`;

/** A complex field: begin / instr / separate / cached result / end, each in its own run. */
const complexField = (instr: string, cached: string): string =>
  `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${
    cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`
  }<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
const simpleField = (instr: string, cached = ''): string =>
  `<w:p><w:fldSimple w:instr=" ${instr.replace(/"/g, '&quot;')} ">${cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`}</w:fldSimple></w:p>`;

// ===========================================================================
// 1. §17.3.2.43 horizontal text scaling + §17.3.2.10/17/23/31 text effects
// ===========================================================================

describe('Round 4 §17.3.2.43: w:w (horizontal text scaling)', () => {
  const run = (rPr: string): TextRunNode => textRuns(paragraphs(parse({ body: para('x', '', rPr) }))[0])[0] as TextRunNode;

  it('parses the percentage', () => {
    expect(run('<w:w w:val="150"/>').style.textScalePct).toBe(150);
    expect(run('<w:w w:val="50"/>').style.textScalePct).toBe(50);
  });

  it('omits the property at 100% and when absent', () => {
    expect(run('<w:w w:val="100"/>').style.textScalePct).toBeUndefined();
    expect(run('<w:b/>').style.textScalePct).toBeUndefined();
  });

  it('clamps to 10..600 and ignores non-positive values', () => {
    expect(run('<w:w w:val="2"/>').style.textScalePct).toBe(10);
    expect(run('<w:w w:val="9000"/>').style.textScalePct).toBe(600);
    expect(run('<w:w w:val="0"/>').style.textScalePct).toBeUndefined();
    expect(run('<w:w w:val="-50"/>').style.textScalePct).toBeUndefined();
  });

  it('lets w:val="100" reset an inherited 125 scale (style → direct), while 125 still flows through otherwise', () => {
    const doc = parse({
      styles: normalStyle + pStyle('Wide', `<w:rPr><w:w w:val="125"/></w:rPr>`) + cStyle('Narrow', '<w:w w:val="80"/>'),
      body: [
        para('inherited', '<w:pStyle w:val="Wide"/>'),
        para('reset', '<w:pStyle w:val="Wide"/>', '<w:w w:val="100"/>'),
        `<w:p><w:pPr><w:pStyle w:val="Wide"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Narrow"/></w:rPr><w:t>cstyle</w:t></w:r></w:p>`,
        `<w:p><w:pPr><w:pStyle w:val="Wide"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Narrow"/><w:w w:val="100"/></w:rPr><w:t>direct</w:t></w:r></w:p>`,
      ].join(''),
    });
    const [inherited, reset, cs, direct] = paragraphs(doc).map((p) => textRuns(p)[0]?.style.textScalePct);
    expect(inherited).toBe(125);
    expect(reset).toBeUndefined();
    expect(cs).toBe(80);
    expect(direct).toBeUndefined();
  });

  it('does not coalesce adjacent runs whose scale differs, but does when equal', () => {
    const doc = parse({
      body: `<w:p><w:r><w:rPr><w:w w:val="120"/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:w w:val="120"/></w:rPr><w:t>b</w:t></w:r><w:r><w:rPr><w:w w:val="90"/></w:rPr><w:t>c</w:t></w:r></w:p>`,
    });
    const runs = textRuns(paragraphs(doc)[0]);
    expect(runs.map((r) => [r.text, r.style.textScalePct])).toEqual([
      ['ab', 120],
      ['c', 90],
    ]);
  });
});

describe('Round 4 §17.3.2.10/17/23/31: shadow / outline / emboss / imprint', () => {
  const effectOf = (rPr: string) => textRuns(paragraphs(parse({ body: para('x', '', rPr) }))[0])[0]?.style.textEffect;

  it('maps each toggle to textEffect', () => {
    expect(effectOf('<w:shadow/>')).toBe('shadow');
    expect(effectOf('<w:outline/>')).toBe('outline');
    expect(effectOf('<w:emboss/>')).toBe('emboss');
    expect(effectOf('<w:imprint/>')).toBe('imprint');
  });

  it('honours w:val="0" / "false" and leaves plain text without an effect', () => {
    expect(effectOf('<w:shadow w:val="0"/>')).toBeUndefined();
    expect(effectOf('<w:outline w:val="false"/>')).toBeUndefined();
    expect(effectOf('<w:b/>')).toBeUndefined();
  });

  it('prefers emboss, then imprint, then outline, then shadow when several are on', () => {
    expect(effectOf('<w:shadow/><w:outline/>')).toBe('outline');
    expect(effectOf('<w:outline/><w:imprint/>')).toBe('imprint');
    expect(effectOf('<w:imprint/><w:emboss/>')).toBe('emboss');
  });

  it('cascades through paragraph style, character-style XOR, and direct override', () => {
    const doc = parse({
      styles: normalStyle + pStyle('Shadowed', `<w:rPr><w:shadow/></w:rPr>`) + cStyle('ShadowToggle', '<w:shadow/>'),
      body: [
        para('inherited', '<w:pStyle w:val="Shadowed"/>'),
        // Character style toggling an already-on property flips it off (§17.7.3).
        `<w:p><w:pPr><w:pStyle w:val="Shadowed"/></w:pPr><w:r><w:rPr><w:rStyle w:val="ShadowToggle"/></w:rPr><w:t>xor</w:t></w:r></w:p>`,
        para('direct-off', '<w:pStyle w:val="Shadowed"/>', '<w:shadow w:val="0"/>'),
        para('plain'),
      ].join(''),
    });
    const [inherited, xor, off, plain] = paragraphs(doc).map((p) => textRuns(p)[0]?.style.textEffect);
    expect(inherited).toBe('shadow');
    expect(xor).toBeUndefined();
    expect(off).toBeUndefined();
    expect(plain).toBeUndefined();
  });

  it('keeps runs with different effects apart and merges equal ones', () => {
    const doc = parse({
      body: `<w:p><w:r><w:rPr><w:emboss/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:emboss/></w:rPr><w:t>b</w:t></w:r><w:r><w:rPr><w:imprint/></w:rPr><w:t>c</w:t></w:r><w:r><w:t>d</w:t></w:r></w:p>`,
    });
    expect(textRuns(paragraphs(doc)[0]).map((r) => [r.text, r.style.textEffect])).toEqual([
      ['ab', 'emboss'],
      ['c', 'imprint'],
      ['d', undefined],
    ]);
  });
});

// ===========================================================================
// 2. §17.3.1.16 line spacing modes
// ===========================================================================

describe('Round 4 §17.3.1.16: w:spacing/@w:lineRule', () => {
  const styleOf = (pPr: string, styles?: string) => paragraphs(parse({ ...(styles !== undefined ? { styles } : {}), body: para('x', pPr) }))[0]?.style;

  it('exact: fixed height in pt', () => {
    const s = styleOf('<w:spacing w:line="360" w:lineRule="exact"/>');
    expect(s?.lineHeightRule).toBe('exact');
    expect(s?.lineHeightPt).toBe(18);
    expect(s?.lineHeight).toBe(18); // legacy field unchanged
  });

  it('atLeast: minimum height in pt', () => {
    const s = styleOf('<w:spacing w:line="400" w:lineRule="atLeast"/>');
    expect(s?.lineHeightRule).toBe('atLeast');
    expect(s?.lineHeightPt).toBe(20);
    expect(s?.lineHeight).toBe(20);
  });

  it('auto: 240ths of a line, no lineHeightPt', () => {
    const s = styleOf('<w:spacing w:line="360" w:lineRule="auto"/>');
    expect(s?.lineHeightRule).toBe('auto');
    expect(s?.lineHeight).toBe(1.5);
    expect(s?.lineHeightPt).toBeUndefined();
  });

  it('a missing lineRule means auto', () => {
    const s = styleOf('<w:spacing w:line="480"/>');
    expect(s?.lineHeightRule).toBe('auto');
    expect(s?.lineHeight).toBe(2);
    expect(s?.lineHeightPt).toBeUndefined();
  });

  it('records nothing when no line spacing is given', () => {
    const s = styleOf('<w:spacing w:before="120"/>');
    expect(s?.lineHeight).toBeUndefined();
    expect(s?.lineHeightRule).toBeUndefined();
    expect(s?.lineHeightPt).toBeUndefined();
  });

  it('cascades from a paragraph style and is replaced (not leaked) by a derived auto rule', () => {
    const styles = normalStyle + pStyle('Fixed', `<w:pPr><w:spacing w:line="300" w:lineRule="exact"/></w:pPr>`) + pStyle('Auto', `<w:pPr><w:spacing w:line="276" w:lineRule="auto"/></w:pPr>`, 'Fixed');
    const doc = parse({
      styles,
      body: [para('a', '<w:pStyle w:val="Fixed"/>'), para('b', '<w:pStyle w:val="Auto"/>'), para('c', '<w:pStyle w:val="Fixed"/><w:spacing w:line="500" w:lineRule="atLeast"/>')].join(''),
    });
    const [a, b, c] = paragraphs(doc).map((p) => p.style);
    expect([a?.lineHeightRule, a?.lineHeightPt]).toEqual(['exact', 15]);
    expect(b?.lineHeightRule).toBe('auto');
    expect(b?.lineHeight).toBeCloseTo(1.15, 5);
    expect(b?.lineHeightPt).toBeUndefined();
    expect([c?.lineHeightRule, c?.lineHeightPt]).toEqual(['atLeast', 25]);
  });
});

// ===========================================================================
// 3. §17.3.1.37 suppressAutoHyphens + §17.3.1.39 textAlignment
// ===========================================================================

describe('Round 4 §17.3.1.37: w:suppressAutoHyphens', () => {
  const style = (pPr: string, styles?: string) => paragraphs(parse({ ...(styles !== undefined ? { styles } : {}), body: para('x', pPr) }))[0]?.style;

  it('is on for a bare element and w:val="1"/"true"', () => {
    expect(style('<w:suppressAutoHyphens/>')?.suppressHyphens).toBe(true);
    expect(style('<w:suppressAutoHyphens w:val="1"/>')?.suppressHyphens).toBe(true);
    expect(style('<w:suppressAutoHyphens w:val="true"/>')?.suppressHyphens).toBe(true);
  });

  it('is absent when unset or w:val="0"/"false"', () => {
    expect(style('')?.suppressHyphens).toBeUndefined();
    expect(style('<w:suppressAutoHyphens w:val="0"/>')?.suppressHyphens).toBeUndefined();
    expect(style('<w:suppressAutoHyphens w:val="false"/>')?.suppressHyphens).toBeUndefined();
  });

  it('cascades from styles, and w:val="0" overrides an inherited true', () => {
    const styles = normalStyle + pStyle('NoHyph', `<w:pPr><w:suppressAutoHyphens/></w:pPr>`) + pStyle('Hyph', `<w:pPr><w:suppressAutoHyphens w:val="0"/></w:pPr>`, 'NoHyph');
    const doc = parse({
      styles,
      body: [
        para('inherits', '<w:pStyle w:val="NoHyph"/>'),
        para('derived-off', '<w:pStyle w:val="Hyph"/>'),
        para('direct-off', '<w:pStyle w:val="NoHyph"/><w:suppressAutoHyphens w:val="0"/>'),
        para('direct-on', '<w:pStyle w:val="Hyph"/><w:suppressAutoHyphens/>'),
      ].join(''),
    });
    expect(paragraphs(doc).map((p) => p.style.suppressHyphens)).toEqual([true, undefined, undefined, true]);
  });
});

describe('Round 4 §17.3.1.39: w:textAlignment', () => {
  const style = (pPr: string, styles?: string) => paragraphs(parse({ ...(styles !== undefined ? { styles } : {}), body: para('x', pPr) }))[0]?.style;

  it('reads every defined value', () => {
    for (const v of ['top', 'center', 'baseline', 'bottom', 'auto'] as const) {
      expect(style(`<w:textAlignment w:val="${v}"/>`)?.textVerticalAlign).toBe(v);
    }
  });

  it('ignores unknown values and absence', () => {
    expect(style('<w:textAlignment w:val="diagonal"/>')?.textVerticalAlign).toBeUndefined();
    expect(style('')?.textVerticalAlign).toBeUndefined();
  });

  it('cascades from a style and can be overridden directly', () => {
    const styles = normalStyle + pStyle('Centered', `<w:pPr><w:textAlignment w:val="center"/></w:pPr>`);
    const doc = parse({ styles, body: para('a', '<w:pStyle w:val="Centered"/>') + para('b', '<w:pStyle w:val="Centered"/><w:textAlignment w:val="baseline"/>') });
    expect(paragraphs(doc).map((p) => p.style.textVerticalAlign)).toEqual(['center', 'baseline']);
  });
});

// ===========================================================================
// 4. §17.4.57 / §17.4.43 / §17.4.47 table layout, caption, description
// ===========================================================================

describe('Round 4 §17.4.57/43/47: tblLayout, tblCaption, tblDescription', () => {
  const table = (tblPr: string, style = ''): string =>
    `<w:tbl><w:tblPr>${style}${tblPr}</w:tblPr><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
  const parseTable = (tblPr: string, opts: { styleId?: string; styles?: string } = {}): TableBlock =>
    firstTable(
      parse({
        ...(opts.styles !== undefined ? { styles: opts.styles } : {}),
        body: table(tblPr, opts.styleId !== undefined ? `<w:tblStyle w:val="${opts.styleId}"/>` : '') + '<w:p/>',
      }),
    );

  it('parses fixed layout + caption + description together', () => {
    const t = parseTable(`<w:tblLayout w:type="fixed"/><w:tblCaption w:val="Results by cohort"/><w:tblDescription w:val="Mean score for each cohort across three trials."/>`);
    expect(t.layout).toBe('fixed');
    expect(t.caption).toBe('Results by cohort');
    expect(t.description).toBe('Mean score for each cohort across three trials.');
  });

  it('parses autofit and leaves everything undefined when unspecified', () => {
    expect(parseTable('<w:tblLayout w:type="autofit"/>').layout).toBe('autofit');
    const bare = parseTable('');
    expect(bare.layout).toBeUndefined();
    expect(bare.caption).toBeUndefined();
    expect(bare.description).toBeUndefined();
  });

  it('ignores unknown layout types and blank caption / description', () => {
    const t = parseTable(`<w:tblLayout w:type="weird"/><w:tblCaption w:val=""/><w:tblDescription w:val="   "/>`);
    expect(t.layout).toBeUndefined();
    expect(t.caption).toBeUndefined();
    expect(t.description).toBeUndefined();
  });

  it('cascades tblLayout from the table style, with direct tblPr taking precedence', () => {
    const styles =
      normalStyle +
      `<w:style w:type="table" w:styleId="FixedBase"><w:name w:val="FixedBase"/><w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr></w:style>` +
      `<w:style w:type="table" w:styleId="Derived"><w:name w:val="Derived"/><w:basedOn w:val="FixedBase"/></w:style>`;
    expect(parseTable('', { styleId: 'FixedBase', styles }).layout).toBe('fixed');
    expect(parseTable('', { styleId: 'Derived', styles }).layout).toBe('fixed'); // via basedOn
    expect(parseTable('<w:tblLayout w:type="autofit"/>', { styleId: 'FixedBase', styles }).layout).toBe('autofit');
  });
});

// ===========================================================================
// 5. §17.3.3.1 w:br/@w:clear + hyphen / cr verification
// ===========================================================================

describe('Round 4 §17.3.3.1: w:br/@w:clear', () => {
  const breaks = (runInner: string): BreakNode[] => breaksOf(paragraphs(parse({ body: `<w:p><w:r><w:t>a</w:t>${runInner}<w:t>b</w:t></w:r></w:p>` }))[0]);

  it('records left / right / all on line breaks', () => {
    expect(breaks('<w:br w:clear="all"/>')).toEqual([{ kind: 'break', breakType: 'line', clear: 'all' }]);
    expect(breaks('<w:br w:type="textWrapping" w:clear="left"/>')).toEqual([{ kind: 'break', breakType: 'line', clear: 'left' }]);
    expect(breaks('<w:br w:clear="right"/>')).toEqual([{ kind: 'break', breakType: 'line', clear: 'right' }]);
  });

  it('normalises none / unknown / missing to undefined', () => {
    for (const inner of ['<w:br w:clear="none"/>', '<w:br w:clear="both"/>', '<w:br/>']) {
      const [b] = breaks(inner);
      expect(b?.breakType).toBe('line');
      expect(b?.clear).toBeUndefined();
      expect(b !== undefined && 'clear' in b).toBe(false);
    }
  });

  it('does not attach clear to page or column breaks', () => {
    expect(breaks('<w:br w:type="page" w:clear="all"/>')).toEqual([{ kind: 'break', breakType: 'page' }]);
    expect(breaks('<w:br w:type="column" w:clear="left"/>')).toEqual([{ kind: 'break', breakType: 'column' }]);
  });

  it('keeps the text on both sides of the break', () => {
    const p = paragraphs(parse({ body: `<w:p><w:r><w:t>a</w:t><w:br w:clear="all"/><w:t>b</w:t></w:r></w:p>` }))[0];
    expect(p?.children.map((c: InlineNode) => c.kind)).toEqual(['text', 'break', 'text']);
  });
});

describe('Round 4 §17.3.3: w:noBreakHyphen / w:softHyphen / w:cr', () => {
  it('emits U+2011 and U+00AD inside the surrounding text run', () => {
    const doc = parse({ body: `<w:p><w:r><w:t>non</w:t><w:noBreakHyphen/><w:t>break</w:t><w:softHyphen/><w:t>able</w:t></w:r></w:p>` });
    const p = paragraphs(doc)[0];
    expect(textOf(p)).toBe('non‑break­able');
    expect(textRuns(p)).toHaveLength(1);
  });

  it('turns w:cr into a plain line break with no clear', () => {
    const p = paragraphs(parse({ body: `<w:p><w:r><w:t>one</w:t><w:cr/><w:t>two</w:t></w:r></w:p>` }))[0];
    expect(p?.children.map((c) => c.kind)).toEqual(['text', 'break', 'text']);
    expect(breaksOf(p)).toEqual([{ kind: 'break', breakType: 'line' }]);
    expect(textOf(p)).toBe('onetwo');
  });
});

// ===========================================================================
// 6. §17.6.12 pgNumType/@fmt + §17.6.23 sectPr/vAlign
// ===========================================================================

describe('Round 4 §17.6.12 / §17.6.23: page-number format and vertical alignment', () => {
  const setup = (sectInner: string) => parse({ body: para('x'), sectPr: DEFAULT_SECT + sectInner }).sections[0]?.pageSetup;

  it('reads lowerRoman page numbers and a centred title page', () => {
    const s = setup('<w:pgNumType w:fmt="lowerRoman" w:start="1"/><w:vAlign w:val="center"/>');
    expect(s?.pageNumberFormat).toBe('lowerRoman');
    expect(s?.pageNumberStart).toBe(1);
    expect(s?.verticalAlign).toBe('center');
  });

  it('accepts every vertical alignment', () => {
    for (const v of ['top', 'center', 'bottom', 'both'] as const) {
      expect(setup(`<w:vAlign w:val="${v}"/>`)?.verticalAlign).toBe(v);
    }
  });

  it('passes other number formats through and ignores invalid vAlign', () => {
    for (const fmt of ['decimal', 'upperRoman', 'lowerLetter', 'upperLetter']) {
      expect(setup(`<w:pgNumType w:fmt="${fmt}"/>`)?.pageNumberFormat).toBe(fmt);
    }
    expect(setup('<w:vAlign w:val="middle"/>')?.verticalAlign).toBeUndefined();
  });

  it('is absent when the elements are missing', () => {
    const s = setup('');
    expect(s?.pageNumberFormat).toBeUndefined();
    expect(s?.verticalAlign).toBeUndefined();
    expect(setup('<w:pgNumType w:start="5"/>')?.pageNumberFormat).toBeUndefined();
  });

  it('reads front matter and body sections independently', () => {
    const doc = parse({
      body:
        `<w:p><w:pPr><w:sectPr>${DEFAULT_SECT}<w:pgNumType w:fmt="lowerRoman" w:start="1"/><w:vAlign w:val="center"/></w:sectPr></w:pPr><w:r><w:t>Title page</w:t></w:r></w:p>` +
        para('Chapter 1'),
      sectPr: DEFAULT_SECT + '<w:pgNumType w:fmt="decimal" w:start="1"/>',
    });
    expect(doc.sections).toHaveLength(2);
    expect(doc.sections[0]?.pageSetup.pageNumberFormat).toBe('lowerRoman');
    expect(doc.sections[0]?.pageSetup.verticalAlign).toBe('center');
    expect(doc.sections[1]?.pageSetup.pageNumberFormat).toBe('decimal');
    expect(doc.sections[1]?.pageSetup.verticalAlign).toBeUndefined();
  });
});

// ===========================================================================
// 7. §17.16.5 DOCPROPERTY / CREATEDATE / SAVEDATE + docProps/custom.xml
// ===========================================================================

const custom = (inner: string): string => inner;
const prop = (pid: number, name: string, vt: string): string => `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${pid}" name="${name}">${vt}</property>`;

const CORE =
  `<dc:title>On Fields</dc:title><dc:creator>Ada Lovelace</dc:creator><dc:subject>Computation</dc:subject>` +
  `<cp:keywords>engines, notes</cp:keywords><dc:description>Draft comment</dc:description>` +
  `<dcterms:created xsi:type="dcterms:W3CDTF">2023-04-05T09:30:00Z</dcterms:created>` +
  `<dcterms:modified xsi:type="dcterms:W3CDTF">2024-11-23T17:45:10Z</dcterms:modified>`;

const CUSTOM = custom(
  prop(2, 'DOI', `<vt:lpwstr>10.1000/xyz123</vt:lpwstr>`) +
    prop(3, 'Thesis Advisor', `<vt:lpwstr>Dr. Grace Hopper</vt:lpwstr>`) +
    prop(4, 'Revision', `<vt:i4>7</vt:i4>`) +
    prop(5, 'Score', `<vt:r8>3.5</vt:r8>`) +
    prop(6, 'Peer Reviewed', `<vt:bool>true</vt:bool>`) +
    prop(7, 'Deadline', `<vt:filetime>2025-01-31T00:00:00Z</vt:filetime>`),
);

describe('Round 4 §17.16.5: DOCPROPERTY', () => {
  const run = (instr: string, cached = '', pkg: Partial<Pkg> = {}): string =>
    textOf(paragraphs(parse({ core: CORE, custom: CUSTOM, body: complexField(instr, cached), ...pkg }))[0]);

  it('resolves a custom property from docProps/custom.xml', () => {
    expect(run('DOCPROPERTY "DOI"')).toBe('10.1000/xyz123');
    expect(run('DOCPROPERTY DOI')).toBe('10.1000/xyz123');
  });

  it('resolves quoted names containing spaces', () => {
    expect(run('DOCPROPERTY "Thesis Advisor"')).toBe('Dr. Grace Hopper');
    expect(run('DOCPROPERTY "Thesis Advisor" \\* MERGEFORMAT')).toBe('Dr. Grace Hopper');
  });

  it('looks names up case-insensitively', () => {
    expect(run('DOCPROPERTY doi')).toBe('10.1000/xyz123');
    expect(run('DOCPROPERTY "thesis ADVISOR"')).toBe('Dr. Grace Hopper');
  });

  it('reads every vt value type', () => {
    expect(run('DOCPROPERTY Revision')).toBe('7');
    expect(run('DOCPROPERTY Score')).toBe('3.5');
    expect(run('DOCPROPERTY "Peer Reviewed"')).toBe('true');
    expect(run('DOCPROPERTY Deadline')).toBe('2025-01-31T00:00:00Z');
  });

  it('resolves the built-in core properties', () => {
    expect(run('DOCPROPERTY Title')).toBe('On Fields');
    expect(run('DOCPROPERTY Author')).toBe('Ada Lovelace');
    expect(run('DOCPROPERTY subject')).toBe('Computation');
    expect(run('DOCPROPERTY Keywords')).toBe('engines, notes');
    expect(run('DOCPROPERTY Comments')).toBe('Draft comment');
  });

  it('works for simple fields (w:fldSimple) too', () => {
    const doc = parse({ core: CORE, custom: CUSTOM, body: simpleField('DOCPROPERTY "Thesis Advisor"') });
    expect(textOf(paragraphs(doc)[0])).toBe('Dr. Grace Hopper');
  });

  it('keeps Word’s cached text when there is one', () => {
    expect(run('DOCPROPERTY "DOI"', 'cached-value')).toBe('cached-value');
  });

  it('honours \\* Upper / Lower / FirstCap / Caps', () => {
    expect(run('DOCPROPERTY "Thesis Advisor" \\* Upper')).toBe('DR. GRACE HOPPER');
    expect(run('DOCPROPERTY "Thesis Advisor" \\* Lower')).toBe('dr. grace hopper');
    expect(run('DOCPROPERTY "Thesis Advisor" \\* FirstCap')).toBe('Dr. grace hopper');
    expect(run('DOCPROPERTY \\* Caps "thesis advisor"')).toBe('Dr. Grace Hopper');
    expect(run('DOCPROPERTY Title \\*Upper')).toBe('ON FIELDS');
  });

  it('prefers core properties over a custom property of the same name', () => {
    const clash = custom(prop(2, 'Title', `<vt:lpwstr>Custom Title</vt:lpwstr>`));
    expect(run('DOCPROPERTY Title', '', { custom: clash })).toBe('On Fields');
    expect(run('DOCPROPERTY Title', '', { custom: clash, core: '' })).toBe('Custom Title');
  });

  it('renders nothing for unknown properties or a missing custom part', () => {
    expect(run('DOCPROPERTY "No Such Thing"')).toBe('');
    expect(run('DOCPROPERTY DOI', '', { custom: undefined })).toBe('');
    expect(run('DOCPROPERTY')).toBe('');
  });

  it('finds docProps/custom.xml by relationship, by fallback path, and under a different part name', () => {
    expect(run('DOCPROPERTY DOI', '', { customMode: 'rel' })).toBe('10.1000/xyz123');
    expect(run('DOCPROPERTY DOI', '', { customMode: 'fallback' })).toBe('10.1000/xyz123');
    expect(run('DOCPROPERTY DOI', '', { customMode: 'rel-elsewhere' })).toBe('10.1000/xyz123');
  });

  it('survives a malformed custom part with a diagnostic instead of failing', () => {
    const doc = parseDocument(makeDocx({ core: CORE, custom: '<property name="x"><vt:lpwstr>oops', body: complexField('DOCPROPERTY x', '') }));
    expect(doc.kind).toBe('flow');
    expect(doc.diagnostics.some((d) => d.part === 'docProps/custom.xml')).toBe(true);
  });
});

describe('Round 4 §17.16.5: CREATEDATE / SAVEDATE', () => {
  const field = (instr: string, cached = '', pkg: Partial<Pkg> = {}): FieldNode | undefined =>
    fieldsOf(paragraphs(parse({ core: CORE, body: complexField(instr, cached), ...pkg }))[0])[0];

  it('fills in an uncached CREATEDATE with the ISO day from dcterms:created', () => {
    const f = field('CREATEDATE \\@ "MMMM d, yyyy"');
    expect(f?.fieldType).toBe('date');
    expect(f?.fallbackText).toBe('2023-04-05');
  });

  it('fills in an uncached SAVEDATE with the ISO day from dcterms:modified', () => {
    expect(field('SAVEDATE')?.fallbackText).toBe('2024-11-23');
  });

  it('works for w:fldSimple', () => {
    const doc = parse({ core: CORE, body: simpleField('CREATEDATE') + simpleField('SAVEDATE') });
    const [a, b] = paragraphs(doc).map((p) => fieldsOf(p)[0]?.fallbackText);
    expect([a, b]).toEqual(['2023-04-05', '2024-11-23']);
  });

  it('keeps Word’s cached result when present', () => {
    expect(field('SAVEDATE', 'January 5, 2025')?.fallbackText).toBe('January 5, 2025');
    expect(field('CREATEDATE', 'April 5, 2023')?.fallbackText).toBe('April 5, 2023');
  });

  it('stays empty without the core date, and DATE / TIME never use core properties', () => {
    expect(field('CREATEDATE', '', { core: '<dc:title>t</dc:title>' })?.fallbackText).toBe('');
    expect(field('SAVEDATE', '', { core: undefined })?.fallbackText).toBe('');
    expect(field('DATE')?.fallbackText).toBe('');
    expect(field('TIME')?.fallbackText).toBe('');
  });

  it('passes through a non-ISO stored date unchanged', () => {
    expect(field('CREATEDATE', '', { core: '<dcterms:created>sometime in 2020</dcterms:created>' })?.fallbackText).toBe('sometime in 2020');
  });

  it('exposes DOCPROPERTY CreateTime / SaveTime as ISO days too', () => {
    const doc = parse({ core: CORE, body: complexField('DOCPROPERTY CreateTime', '') + complexField('DOCPROPERTY SaveTime', '') });
    expect(paragraphs(doc).map((p) => textOf(p))).toEqual(['2023-04-05', '2024-11-23']);
  });
});

describe('Round 4 §17.16.5: FILENAME and existing metadata stay intact', () => {
  it('leaves an uncached FILENAME field empty rather than inventing a name, and keeps cached text', () => {
    const doc = parse({ core: CORE, body: complexField('FILENAME', '') + complexField('FILENAME', 'thesis.docx') });
    const [a, b] = paragraphs(doc);
    expect(textOf(a)).toBe('');
    expect(textOf(b)).toBe('thesis.docx');
  });

  it('still exposes metadata.createdAt / modifiedAt and the TITLE / AUTHOR fields', () => {
    const doc = parse({ core: CORE, body: complexField('TITLE', '') + complexField('AUTHOR \\* Upper', '') });
    expect(doc.metadata.createdAt).toBe('2023-04-05T09:30:00Z');
    expect(doc.metadata.modifiedAt).toBe('2024-11-23T17:45:10Z');
    expect(paragraphs(doc).map((p) => textOf(p))).toEqual(['On Fields', 'ADA LOVELACE']);
  });
});
