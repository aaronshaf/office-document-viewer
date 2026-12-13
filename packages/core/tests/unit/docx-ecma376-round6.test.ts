import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type ChartNode,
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
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';

interface Pkg {
  readonly body: string;
  readonly styles?: string;
  /** Extra parts keyed by package path (e.g. `word/charts/chart1.xml`). */
  readonly parts?: Readonly<Record<string, string>>;
  /** Extra `Relationship` elements for `word/_rels/document.xml.rels`. */
  readonly rels?: string;
}

const DEFAULT_SECT = `<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>`;
const XML_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

function makeDocx(pkg: Pkg): Uint8Array {
  const overrides = [`<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`];
  const docRels: string[] = [];
  const parts: Record<string, Uint8Array> = {};
  if (pkg.styles !== undefined) {
    overrides.push(`<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`);
    docRels.push(`<Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/>`);
    parts['word/styles.xml'] = strToU8(`${XML_HEAD}<w:styles xmlns:w="${W}">${pkg.styles}</w:styles>`);
  }
  for (const [path, xml] of Object.entries(pkg.parts ?? {})) parts[path] = strToU8(xml);
  if (pkg.rels !== undefined) docRels.push(pkg.rels);

  const documentXml = `${XML_HEAD}<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:c="${C}"><w:body>${pkg.body}<w:sectPr>${DEFAULT_SECT}</w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `${XML_HEAD}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${REL}">${docRels.join('')}</Relationships>`),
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
const run = (text: string, rPr = ''): string => `<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r>`;
const para = (inner: string, pPr = ''): string => `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}${inner}</w:p>`;

const docDefaults = (rPr: string): string => `<w:docDefaults><w:rPrDefault><w:rPr>${rPr}</w:rPr></w:rPrDefault></w:docDefaults>`;
const normalStyle = (inner = ''): string => `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>${inner}</w:style>`;
const pStyle = (id: string, inner = '', basedOn = 'Normal'): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/>${inner}</w:style>`;
const cStyle = (id: string, rPr: string): string => `<w:style w:type="character" w:styleId="${id}"><w:name w:val="${id}"/><w:rPr>${rPr}</w:rPr></w:style>`;

// ===========================================================================
// 1. §17.3.2.9 w:em (emphasis mark)
// ===========================================================================

describe('Round 6 §17.3.2.9: w:em emphasis marks', () => {
  it.each(['dot', 'comma', 'circle', 'underDot'] as const)('parses direct w:em="%s" onto RunStyle.emphasisMark', (val) => {
    const doc = parse({ body: para(run('mark', `<w:em w:val="${val}"/>`)) });
    expect(textRuns(paragraphs(doc)[0])[0]?.style.emphasisMark).toBe(val);
  });

  it('omits emphasisMark for w:em="none", unknown values and when absent', () => {
    const doc = parse({
      body: para(run('a', '<w:em w:val="none"/>')) + para(run('b', '<w:em w:val="sparkle"/>')) + para(run('c')),
    });
    for (const p of paragraphs(doc)) expect(textRuns(p)[0]?.style).not.toHaveProperty('emphasisMark');
  });

  it('cascades docDefaults → table style → paragraph style → character style → direct formatting', () => {
    const styles =
      docDefaults('<w:em w:val="dot"/>') +
      normalStyle() +
      pStyle('Comma', '<w:rPr><w:em w:val="comma"/></w:rPr>') +
      cStyle('Circle', '<w:em w:val="circle"/>') +
      `<w:style w:type="table" w:styleId="TblEm"><w:name w:val="TblEm"/><w:rPr><w:em w:val="underDot"/></w:rPr></w:style>`;
    const body =
      para(run('inherit-default')) +
      para(run('para-style'), '<w:pStyle w:val="Comma"/>') +
      para(run('char-style', '<w:rStyle w:val="Circle"/>'), '<w:pStyle w:val="Comma"/>') +
      para(run('direct', '<w:rStyle w:val="Circle"/><w:em w:val="underDot"/>'), '<w:pStyle w:val="Comma"/>') +
      `<w:tbl><w:tblPr><w:tblStyle w:val="TblEm"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${para(run('in-table'))}</w:tc></w:tr></w:tbl>`;
    const doc = parse({ body, styles });
    const marks = paragraphs(doc).map((p) => textRuns(p)[0]?.style.emphasisMark);
    expect(marks).toEqual(['dot', 'comma', 'circle', 'underDot']);
    const cell = firstTable(doc).rows[0]?.cells[0];
    const inner = cell?.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(textRuns(inner)[0]?.style.emphasisMark).toBe('underDot');
  });

  it('lets w:em="none" at any later layer cancel an inherited mark', () => {
    const styles = docDefaults('<w:em w:val="dot"/>') + normalStyle() + pStyle('NoMark', '<w:rPr><w:em w:val="none"/></w:rPr>') + cStyle('NoMarkChar', '<w:em w:val="none"/>');
    const doc = parse({
      body:
        para(run('style-none'), '<w:pStyle w:val="NoMark"/>') +
        para(run('char-none', '<w:rStyle w:val="NoMarkChar"/>')) +
        para(run('direct-none', '<w:em w:val="none"/>')) +
        para(run('still-dot')),
      styles,
    });
    const marks = paragraphs(doc).map((p) => textRuns(p)[0]?.style.emphasisMark);
    expect(marks).toEqual([undefined, undefined, undefined, 'dot']);
  });

  it('coalesces adjacent runs with the same mark and splits runs whose marks differ', () => {
    const doc = parse({
      body:
        para(run('ab', '<w:em w:val="dot"/>') + run('cd', '<w:em w:val="dot"/>')) +
        para(run('ab', '<w:em w:val="dot"/>') + run('cd', '<w:em w:val="comma"/>')) +
        para(run('ab', '<w:em w:val="dot"/>') + run('cd')),
    });
    const [same, different, markless] = paragraphs(doc);
    expect(textRuns(same).map((r) => r.text)).toEqual(['abcd']);
    expect(textRuns(different).map((r) => r.text)).toEqual(['ab', 'cd']);
    expect(textRuns(markless).map((r) => r.text)).toEqual(['ab', 'cd']);
  });
});

// ===========================================================================
// 2. §17.3.2.19 w:kern (font kerning)
// ===========================================================================

describe('Round 6 §17.3.2.19: w:kern font kerning threshold', () => {
  it('converts half-points to pt', () => {
    const doc = parse({ body: para(run('a', '<w:kern w:val="24"/>')) + para(run('b', '<w:kern w:val="21"/>')) });
    const [a, b] = paragraphs(doc);
    expect(textRuns(a)[0]?.style.kerningPt).toBe(12);
    expect(textRuns(b)[0]?.style.kerningPt).toBe(10.5);
  });

  it('omits kerningPt when w:kern is absent or malformed', () => {
    const doc = parse({ body: para(run('a')) + para(run('b', '<w:kern/>')) + para(run('c', '<w:kern w:val="big"/>')) });
    for (const p of paragraphs(doc)) expect(textRuns(p)[0]?.style).not.toHaveProperty('kerningPt');
  });

  it('clamps to 0..1638 pt', () => {
    const doc = parse({ body: para(run('a', '<w:kern w:val="999999"/>')) + para(run('b', '<w:kern w:val="3276"/>')) + para(run('c', '<w:kern w:val="-8"/>')) });
    const [a, b, c] = paragraphs(doc);
    expect(textRuns(a)[0]?.style.kerningPt).toBe(1638);
    expect(textRuns(b)[0]?.style.kerningPt).toBe(1638);
    expect(textRuns(c)[0]?.style.kerningPt).toBe(0);
  });

  it('cascades through styles, and an explicit 0 disables an inherited threshold (kept in the IR)', () => {
    const styles =
      docDefaults('<w:kern w:val="28"/>') +
      normalStyle() +
      pStyle('Big', '<w:rPr><w:kern w:val="40"/></w:rPr>') +
      cStyle('NoKern', '<w:kern w:val="0"/>');
    const doc = parse({
      body:
        para(run('default')) +
        para(run('para-style'), '<w:pStyle w:val="Big"/>') +
        para(run('char-zero', '<w:rStyle w:val="NoKern"/>'), '<w:pStyle w:val="Big"/>') +
        para(run('direct-zero', '<w:kern w:val="0"/>')) +
        para(run('direct-override', '<w:rStyle w:val="NoKern"/><w:kern w:val="16"/>'), '<w:pStyle w:val="Big"/>'),
      styles,
    });
    const kern = paragraphs(doc).map((p) => textRuns(p)[0]?.style.kerningPt);
    expect(kern).toEqual([14, 20, 0, 0, 8]);
  });

  it('coalesces adjacent runs with equal thresholds only', () => {
    const doc = parse({
      body:
        para(run('ab', '<w:kern w:val="24"/>') + run('cd', '<w:kern w:val="24"/>')) +
        para(run('ab', '<w:kern w:val="24"/>') + run('cd', '<w:kern w:val="32"/>')) +
        para(run('ab', '<w:kern w:val="0"/>') + run('cd')),
    });
    const [same, different, zeroVsNone] = paragraphs(doc);
    expect(textRuns(same).map((r) => r.text)).toEqual(['abcd']);
    expect(textRuns(different).map((r) => r.text)).toEqual(['ab', 'cd']);
    expect(textRuns(zeroVsNone).map((r) => r.text)).toEqual(['ab', 'cd']);
  });
});

// ===========================================================================
// 3. §17.3.1.45 w:wordWrap
// ===========================================================================

describe('Round 6 §17.3.1.45: w:wordWrap', () => {
  it('emits wordWrap:false only for an explicit off', () => {
    const doc = parse({
      body:
        para(run('off-zero'), '<w:wordWrap w:val="0"/>') +
        para(run('off-false'), '<w:wordWrap w:val="false"/>') +
        para(run('off-word'), '<w:wordWrap w:val="off"/>') +
        para(run('on-bare'), '<w:wordWrap/>') +
        para(run('on-1'), '<w:wordWrap w:val="1"/>') +
        para(run('unset')),
    });
    const flags = paragraphs(doc).map((p) => p.style.wordWrap);
    expect(flags).toEqual([false, false, false, undefined, undefined, undefined]);
    for (const p of paragraphs(doc).slice(3)) expect(p.style).not.toHaveProperty('wordWrap');
  });

  it('cascades through paragraph styles; direct on/off overrides the style', () => {
    const styles = normalStyle() + pStyle('NoWrap', '<w:pPr><w:wordWrap w:val="0"/></w:pPr>') + pStyle('Child', '', 'NoWrap');
    const doc = parse({
      body:
        para(run('plain')) +
        para(run('styled'), '<w:pStyle w:val="NoWrap"/>') +
        para(run('inherited'), '<w:pStyle w:val="Child"/>') +
        para(run('cleared'), '<w:pStyle w:val="NoWrap"/><w:wordWrap w:val="1"/>') +
        para(run('direct-off'), '<w:wordWrap w:val="0"/>'),
      styles,
    });
    expect(paragraphs(doc).map((p) => p.style.wordWrap)).toEqual([undefined, false, false, undefined, false]);
  });

  it('takes the docDefaults paragraph layer into account', () => {
    const styles = `<w:docDefaults><w:pPrDefault><w:pPr><w:wordWrap w:val="0"/></w:pPr></w:pPrDefault></w:docDefaults>` + normalStyle();
    const doc = parse({ body: para(run('a')) + para(run('b'), '<w:wordWrap/>'), styles });
    expect(paragraphs(doc).map((p) => p.style.wordWrap)).toEqual([false, undefined]);
  });
});

// ===========================================================================
// 4. §17.3.1.38 w:suppressLineNumbers
// ===========================================================================

describe('Round 6 §17.3.1.38: w:suppressLineNumbers', () => {
  it('emits suppressLineNumbers:true only when on', () => {
    const doc = parse({
      body:
        para(run('bare'), '<w:suppressLineNumbers/>') +
        para(run('one'), '<w:suppressLineNumbers w:val="1"/>') +
        para(run('true'), '<w:suppressLineNumbers w:val="true"/>') +
        para(run('zero'), '<w:suppressLineNumbers w:val="0"/>') +
        para(run('unset')),
    });
    expect(paragraphs(doc).map((p) => p.style.suppressLineNumbers)).toEqual([true, true, true, undefined, undefined]);
    expect(paragraphs(doc)[3]?.style).not.toHaveProperty('suppressLineNumbers');
    expect(paragraphs(doc)[4]?.style).not.toHaveProperty('suppressLineNumbers');
  });

  it('cascades through the style chain and w:val="0" clears an inherited suppression', () => {
    const styles = normalStyle() + pStyle('Quiet', '<w:pPr><w:suppressLineNumbers/></w:pPr>') + pStyle('QuietChild', '', 'Quiet') + pStyle('Loud', '<w:pPr><w:suppressLineNumbers w:val="0"/></w:pPr>', 'Quiet');
    const doc = parse({
      body:
        para(run('a'), '<w:pStyle w:val="Quiet"/>') +
        para(run('b'), '<w:pStyle w:val="QuietChild"/>') +
        para(run('c'), '<w:pStyle w:val="Loud"/>') +
        para(run('d'), '<w:pStyle w:val="Quiet"/><w:suppressLineNumbers w:val="0"/>') +
        para(run('e'), '<w:pStyle w:val="Loud"/><w:suppressLineNumbers/>'),
      styles,
    });
    expect(paragraphs(doc).map((p) => p.style.suppressLineNumbers)).toEqual([true, true, undefined, undefined, true]);
  });
});

// ===========================================================================
// 5. §17.4.18 w:tcPr/w:hideMark
// ===========================================================================

describe('Round 6 §17.4.18: w:tcPr/w:hideMark', () => {
  const cell = (tcPr: string): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${tcPr}</w:tcPr><w:p/></w:tc>`;
  const table = (cells: string): string => `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${cells}</w:tr></w:tbl>`;

  it('sets TableCell.hideMark only when the toggle is on', () => {
    const doc = parse({ body: table(cell('<w:hideMark/>') + cell('<w:hideMark w:val="1"/>') + cell('<w:hideMark w:val="0"/>') + cell('')) + para(run('after')) });
    const cells = firstTable(doc).rows[0]?.cells ?? [];
    expect(cells.map((c) => c.hideMark)).toEqual([true, true, undefined, undefined]);
    expect(cells[2]).not.toHaveProperty('hideMark');
    expect(cells[3]).not.toHaveProperty('hideMark');
  });

  it('keeps noWrap and hideMark independent on the same cell', () => {
    const doc = parse({ body: table(cell('<w:noWrap/><w:hideMark/>') + cell('<w:noWrap/>') + cell('<w:hideMark/>') + cell('')) + para(run('after')) });
    const cells = firstTable(doc).rows[0]?.cells ?? [];
    expect(cells.map((c) => [c.noWrap, c.hideMark])).toEqual([
      [true, true],
      [true, undefined],
      [undefined, true],
      [undefined, undefined],
    ]);
  });
});

// ===========================================================================
// 6. §21.2.2.49 c:dLbls (chart data labels)
// ===========================================================================

describe('Round 6 §21.2.2.49: ChartML c:dLbls', () => {
  const CATS = ['North', 'South'];
  const strRef = (vals: readonly string[]): string =>
    `<c:strRef><c:f>S!$A$2</c:f><c:strCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:strCache></c:strRef>`;
  const numRef = (vals: readonly number[]): string =>
    `<c:numRef><c:f>S!$B$2</c:f><c:numCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef>`;
  const ser = (idx: number, extra = ''): string =>
    `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/><c:tx>${strRef([`S${idx}`])}</c:tx>${extra}<c:cat>${strRef(CATS)}</c:cat><c:val>${numRef([1, 2])}</c:val></c:ser>`;
  const chartXml = (plot: string): string =>
    `${XML_HEAD}<c:chartSpace xmlns:c="${C}" xmlns:a="${A}" xmlns:r="${R}"><c:chart><c:plotArea><c:layout/>${plot}</c:plotArea></c:chart></c:chartSpace>`;
  const drawing = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="1" name="Chart"/><a:graphic><a:graphicData uri="${C}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

  const chartFor = (plot: string): ChartNode => {
    const doc = parse({
      body: drawing,
      parts: { 'word/charts/chart1.xml': chartXml(plot) },
      rels: `<Relationship Id="rIdChart" Type="${R}/chart" Target="charts/chart1.xml"/>`,
    });
    const node = paragraphs(doc)
      .flatMap((p) => p.children)
      .find((n: InlineNode): n is ChartNode => n.kind === 'chart');
    if (!node) throw new Error('no chart');
    return node;
  };
  const dLbls = (inner: string): string => `<c:dLbls>${inner}</c:dLbls>`;
  const bar = (chartLevel: string, serLevel = ''): string => `<c:barChart><c:barDir val="col"/>${ser(0, serLevel)}${chartLevel}</c:barChart>`;

  it('flags showVal / showPercent on the plot-level c:dLbls', () => {
    expect(chartFor(bar(dLbls('<c:showVal val="1"/>'))).showDataLabels).toBe(true);
    expect(chartFor(bar(dLbls('<c:showVal val="true"/>'))).showDataLabels).toBe(true);
    expect(chartFor(bar(dLbls('<c:showVal/>'))).showDataLabels).toBe(true);
    expect(chartFor(bar(dLbls('<c:showPercent val="1"/>'))).showDataLabels).toBe(true);
    expect(chartFor(`<c:pieChart>${ser(0)}${dLbls('<c:showPercent val="1"/>')}</c:pieChart>`).showDataLabels).toBe(true);
  });

  it('flags a series-level c:dLbls', () => {
    expect(chartFor(bar('', dLbls('<c:showVal val="1"/>'))).showDataLabels).toBe(true);
    const twoSeries = `<c:barChart><c:barDir val="col"/>${ser(0)}${ser(1, dLbls('<c:showPercent val="true"/>'))}</c:barChart>`;
    expect(chartFor(twoSeries).showDataLabels).toBe(true);
  });

  it('stays unset when labels are absent, off, or cover only categories / series names', () => {
    expect(chartFor(bar('')).showDataLabels).toBeUndefined();
    expect(chartFor(bar(dLbls('<c:showVal val="0"/>'))).showDataLabels).toBeUndefined();
    expect(chartFor(bar(dLbls('<c:showVal val="false"/><c:showPercent val="0"/>'))).showDataLabels).toBeUndefined();
    expect(chartFor(bar(dLbls('<c:showCatName val="1"/><c:showSerName val="1"/>'))).showDataLabels).toBeUndefined();
    expect(chartFor(bar(dLbls(''))).showDataLabels).toBeUndefined();
    expect(chartFor(bar(''))).not.toHaveProperty('showDataLabels');
  });

  it('honours a sibling c:delete that suppresses the labels', () => {
    expect(chartFor(bar(dLbls('<c:delete val="1"/><c:showVal val="1"/>'))).showDataLabels).toBeUndefined();
    expect(chartFor(bar('', dLbls('<c:delete/><c:showVal val="1"/>'))).showDataLabels).toBeUndefined();
    expect(chartFor(bar(dLbls('<c:delete val="0"/><c:showVal val="1"/>'))).showDataLabels).toBe(true);
  });

  it('lets another visible c:dLbls win when one is deleted', () => {
    const doc = bar(dLbls('<c:delete val="1"/><c:showVal val="1"/>'), dLbls('<c:showVal val="1"/>'));
    expect(chartFor(doc).showDataLabels).toBe(true);
  });
});
