import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  parseStyles,
  resolveRunStyle,
  type BlockNode,
  type FlowDocumentIR,
  type ParagraphBlock,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';
import { parseShadingFill, parseRunProps, parseParagraphProps } from '../../src/formats/docx/styles.js';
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
  readonly numbering?: string;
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
  if (pkg.numbering !== undefined) add('word/numbering.xml', 'numbering', 'numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml', pkg.numbering);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${pkg.body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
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
const para = (text: string, pPr = '', rPr = ''): string =>
  `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r></w:p>`;

const el = (xml: string) => parseXml(`<w:x xmlns:w="${W}">${xml}</w:x>`, 'x.xml').children.find((c) => c.type === 'element') as ReturnType<typeof parseXml>;

// ===========================================================================
// 1. w:tblStyleRowBandSize / w:tblStyleColBandSize (§17.4.60 / §17.4.59)
// ===========================================================================

describe('Round 2: tblStyleRowBandSize / tblStyleColBandSize', () => {
  const bandStyle = (extraTblPr: string): string => `<w:style w:type="table" w:styleId="Banded"><w:name w:val="Banded"/>
    <w:tblPr>${extraTblPr}</w:tblPr>
    <w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="AAAAAA"/></w:tcPr></w:tblStylePr>
    <w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:val="clear" w:fill="BBBBBB"/></w:tcPr></w:tblStylePr>
    <w:tblStylePr w:type="band1Vert"><w:tcPr><w:shd w:val="clear" w:fill="CCCCCC"/></w:tcPr></w:tblStylePr>
    <w:tblStylePr w:type="band2Vert"><w:tcPr><w:shd w:val="clear" w:fill="DDDDDD"/></w:tcPr></w:tblStylePr>
  </w:style>`;
  const row = (cols: number): string => `<w:tr>${Array.from({ length: cols }, () => '<w:tc><w:tcPr/><w:p/></w:tc>').join('')}</w:tr>`;
  const table = (tblPr: string, rows: number, cols: number): string =>
    `<w:tbl><w:tblPr><w:tblStyle w:val="Banded"/>${tblPr}</w:tblPr><w:tblGrid>${'<w:gridCol w:w="1000"/>'.repeat(cols)}</w:tblGrid>${Array.from({ length: rows }, () => row(cols)).join('')}</w:tbl>`;
  const rowFills = (t: TableBlock): Array<string | undefined> => t.rows.map((r) => r.cells[0]?.backgroundColor);
  const colFills = (t: TableBlock): Array<string | undefined> => (t.rows[0]?.cells ?? []).map((c) => c.backgroundColor);
  const horzLook = '<w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>';
  const vertLook = '<w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="0"/>';

  it('defaults to single-row bands', () => {
    const t = firstTable(parse({ styles: bandStyle(''), body: table(horzLook, 4, 1) }));
    expect(rowFills(t)).toEqual(['#aaaaaa', '#bbbbbb', '#aaaaaa', '#bbbbbb']);
  });

  it('groups rows into bands of the style-level w:tblStyleRowBandSize', () => {
    const t = firstTable(parse({ styles: bandStyle('<w:tblStyleRowBandSize w:val="2"/>'), body: table(horzLook, 6, 1) }));
    expect(rowFills(t)).toEqual(['#aaaaaa', '#aaaaaa', '#bbbbbb', '#bbbbbb', '#aaaaaa', '#aaaaaa']);
  });

  it('groups columns into bands of w:tblStyleColBandSize', () => {
    const t = firstTable(parse({ styles: bandStyle('<w:tblStyleColBandSize w:val="3"/>'), body: table(vertLook, 1, 7) }));
    expect(colFills(t)).toEqual(['#cccccc', '#cccccc', '#cccccc', '#dddddd', '#dddddd', '#dddddd', '#cccccc']);
  });

  it('lets direct tblPr band sizes override the table style', () => {
    const t = firstTable(parse({ styles: bandStyle('<w:tblStyleRowBandSize w:val="2"/>'), body: table(`${horzLook}<w:tblStyleRowBandSize w:val="3"/>`, 6, 1) }));
    expect(rowFills(t)).toEqual(['#aaaaaa', '#aaaaaa', '#aaaaaa', '#bbbbbb', '#bbbbbb', '#bbbbbb']);
  });

  it('applies direct band sizes when the style declares none, and clamps zero / negative to 1', () => {
    const direct = firstTable(parse({ styles: bandStyle(''), body: table(`${horzLook}<w:tblStyleRowBandSize w:val="2"/>`, 4, 1) }));
    expect(rowFills(direct)).toEqual(['#aaaaaa', '#aaaaaa', '#bbbbbb', '#bbbbbb']);
    for (const bad of ['0', '-4']) {
      const t = firstTable(parse({ styles: bandStyle(`<w:tblStyleRowBandSize w:val="${bad}"/>`), body: table(horzLook, 4, 1) }));
      expect(rowFills(t)).toEqual(['#aaaaaa', '#bbbbbb', '#aaaaaa', '#bbbbbb']);
    }
  });

  it('records band sizes on parsed table styles', () => {
    const sheet = parseStyles(`<w:styles xmlns:w="${W}">${bandStyle('<w:tblStyleRowBandSize w:val="2"/><w:tblStyleColBandSize w:val="4"/>')}</w:styles>`, undefined);
    expect(sheet.styles.get('Banded')?.table).toMatchObject({ rowBandSize: 2, colBandSize: 4 });
  });
});

// ===========================================================================
// 2. w:pBdr/w:between (§17.3.1.5)
// ===========================================================================

describe('Round 2: w:pBdr/w:between paragraph box merging', () => {
  const box = (between: string): string =>
    `<w:pBdr><w:top w:val="single" w:sz="8" w:color="FF0000"/><w:left w:val="single" w:sz="8" w:color="FF0000"/><w:bottom w:val="single" w:sz="8" w:color="FF0000"/><w:right w:val="single" w:sz="8" w:color="FF0000"/>${between}</w:pBdr>`;
  const between = '<w:between w:val="dashed" w:sz="4" w:color="0000FF"/>';

  it('parses the between edge on pBdr', () => {
    const props = parseParagraphProps(el(`<w:pPr>${box(between)}</w:pPr>`), undefined);
    expect(props.borders?.between).toMatchObject({ style: 'dashed', color: '#0000ff' });
    expect(props.borders?.top?.style).toBe('single');
  });

  it('draws the between rule between two matching boxed paragraphs and unifies the frame', () => {
    const [a, b] = paragraphs(parse({ body: para('one', box(between)) + para('two', box(between)) }));
    expect(a?.style.borders?.top?.style).toBe('single');
    expect(a?.style.borders?.bottom).toMatchObject({ style: 'dashed', color: '#0000ff' });
    expect(b?.style.borders?.top).toBeUndefined();
    expect(b?.style.borders?.bottom).toMatchObject({ style: 'single', color: '#ff0000' });
    expect(b?.style.borders?.left?.style).toBe('single');
  });

  it('merges chains of three paragraphs into one frame', () => {
    const [a, b, c] = paragraphs(parse({ body: para('1', box(between)) + para('2', box(between)) + para('3', box(between)) }));
    expect(a?.style.borders?.top).toBeDefined();
    expect(a?.style.borders?.bottom?.style).toBe('dashed');
    expect(b?.style.borders?.top).toBeUndefined();
    expect(b?.style.borders?.bottom?.style).toBe('dashed');
    expect(c?.style.borders?.top).toBeUndefined();
    expect(c?.style.borders?.bottom?.style).toBe('single');
  });

  it('omits the dividing rule when between is none/nil but still unifies the frame', () => {
    const [a, b] = paragraphs(parse({ body: para('one', box('<w:between w:val="nil"/>')) + para('two', box('<w:between w:val="nil"/>')) }));
    expect(a?.style.borders?.bottom).toBeUndefined();
    expect(b?.style.borders?.top).toBeUndefined();
    expect(a?.style.borders?.top?.style).toBe('single');
  });

  it('does not merge paragraphs with different frames, different indents, or no between edge', () => {
    const other = box(between).replace(/FF0000/g, '00FF00');
    const diffFrame = paragraphs(parse({ body: para('one', box(between)) + para('two', other) }));
    expect(diffFrame[0]?.style.borders?.bottom?.style).toBe('single');
    expect(diffFrame[1]?.style.borders?.top?.style).toBe('single');

    const diffIndent = paragraphs(parse({ body: para('one', box(between)) + para('two', `${box(between)}<w:ind w:left="720"/>`) }));
    expect(diffIndent[0]?.style.borders?.bottom?.style).toBe('single');
    expect(diffIndent[1]?.style.borders?.top?.style).toBe('single');

    const noBetween = paragraphs(parse({ body: para('one', box('')) + para('two', box('')) }));
    expect(noBetween[0]?.style.borders?.bottom?.style).toBe('single');
    expect(noBetween[1]?.style.borders?.top?.style).toBe('single');
  });

  it('does not merge across an intervening non-bordered paragraph', () => {
    const [a, , c] = paragraphs(parse({ body: para('one', box(between)) + para('mid') + para('two', box(between)) }));
    expect(a?.style.borders?.bottom?.style).toBe('single');
    expect(c?.style.borders?.top?.style).toBe('single');
  });

  it('inherits between from a paragraph style', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Callout"><w:name w:val="Callout"/><w:pPr>${box(between)}</w:pPr></w:style>`;
    const [a, b] = paragraphs(parse({ styles, body: para('one', '<w:pStyle w:val="Callout"/>') + para('two', '<w:pStyle w:val="Callout"/>') }));
    expect(a?.style.borders?.bottom?.style).toBe('dashed');
    expect(b?.style.borders?.top).toBeUndefined();
  });
});

// ===========================================================================
// 3. beforeAutospacing / afterAutospacing (§17.3.1.33)
// ===========================================================================

describe('Round 2: spacing beforeAutospacing / afterAutospacing', () => {
  const spacing = (attrs: string): string => `<w:spacing ${attrs}/>`;
  const style = (attrs: string) => paragraphs(parse({ body: para('x', spacing(attrs)) }))[0]?.style;

  it('defaults to 14pt (280 twips) when auto spacing is on and the explicit value is absent', () => {
    expect(style('w:beforeAutospacing="1" w:afterAutospacing="1"')).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
    expect(style('w:beforeAutospacing="true"')).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 0 });
    expect(style('w:afterAutospacing="on"')).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 14 });
  });

  it('ignores w:before / w:after on the same w:spacing when autospacing is on (§17.3.1.33)', () => {
    expect(style('w:before="40" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"')).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
    expect(style('w:before="40" w:beforeAutospacing="0" w:after="100" w:afterAutospacing="0"')).toMatchObject({ spaceBeforePt: 2, spaceAfterPt: 5 });
  });

  it('ignores auto spacing when off', () => {
    expect(style('w:beforeAutospacing="0" w:afterAutospacing="false"')).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 0 });
  });

  it('applies through paragraph styles and is overridable by direct formatting', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Web"><w:name w:val="Web"/><w:pPr>${spacing('w:beforeAutospacing="1" w:afterAutospacing="1"')}</w:pPr></w:style>`;
    const [a, b] = paragraphs(parse({ styles, body: para('a', '<w:pStyle w:val="Web"/>') + para('b', `<w:pStyle w:val="Web"/>${spacing('w:before="0" w:after="60"')}`) }));
    expect(a?.style).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
    expect(b?.style).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 3 });
  });
});

// ===========================================================================
// 4. Complex-script run properties w:bCs / w:iCs / w:szCs (§17.3.2)
// ===========================================================================

describe('Round 2: w:bCs / w:iCs / w:szCs on RTL runs', () => {
  const arabic = 'مرحبا بالعالم';
  const hebrew = 'בראשית ברא';

  it('parses bCs / iCs / szCs into RunProps', () => {
    const p = parseRunProps(el('<w:rPr><w:b/><w:bCs w:val="0"/><w:iCs/><w:sz w:val="24"/><w:szCs w:val="36"/></w:rPr>'), undefined);
    expect(p).toMatchObject({ bold: 'on', boldCs: 'off', italicCs: 'on', fontSizePt: 12, fontSizeCsPt: 18 });
  });

  it('uses szCs / bCs / iCs on RTL runs and b / i / sz otherwise', () => {
    const rpr = '<w:b/><w:sz w:val="22"/><w:szCs w:val="40"/><w:iCs/>';
    const [rtl, ltr] = textRuns(paragraphs(parse({ body: `<w:p>${[arabic, 'abc'].map((t, i) => `<w:r><w:rPr>${rpr}${i === 0 ? '<w:rtl/>' : ''}</w:rPr><w:t>${t}</w:t></w:r>`).join('')}</w:p>` }))[0]);
    expect(rtl?.style).toMatchObject({ direction: 'rtl', bold: true, italic: true, fontSizePt: 20 });
    expect(ltr?.style).toMatchObject({ bold: true, fontSizePt: 11 });
    expect(ltr?.style.italic).toBeUndefined();
  });

  it('lets bCs off cancel bold for RTL text and falls back to b when bCs is unset', () => {
    const [off, fallback] = ['<w:b/><w:bCs w:val="0"/><w:rtl/>', '<w:b/><w:rtl/>'].map(
      (rpr) => textRuns(paragraphs(parse({ body: para(hebrew, '', rpr) }))[0])[0]?.style,
    );
    expect(off?.bold).toBeUndefined();
    expect(fallback?.bold).toBe(true);
  });

  it('applies complex-script formatting to Arabic / Hebrew characters even without an explicit w:rtl', () => {
    const run = textRuns(paragraphs(parse({ body: para(hebrew, '', '<w:sz w:val="22"/><w:szCs w:val="32"/><w:bCs/>') }))[0])[0];
    expect(run?.style).toMatchObject({ bold: true, fontSizePt: 16 });
    const latin = textRuns(paragraphs(parse({ body: para('abc', '', '<w:sz w:val="22"/><w:szCs w:val="32"/><w:bCs/>') }))[0])[0];
    expect(latin?.style.bold).toBeUndefined();
    expect(latin?.style.fontSizePt).toBe(11);
  });

  it('inherits through the style cascade', () => {
    const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:szCs w:val="28"/></w:rPr></w:rPrDefault></w:docDefaults>
      <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:rPr><w:iCs/><w:bCs/></w:rPr></w:style>`;
    const sheet = parseStyles(`<w:styles xmlns:w="${W}">${styles}</w:styles>`, undefined);
    const resolved = resolveRunStyle(sheet, { paragraphStyleId: 'Quote', direct: { direction: 'rtl' } });
    expect(resolved.style).toMatchObject({ direction: 'rtl', bold: true, italic: true, fontSizePt: 14 });
    const ltr = resolveRunStyle(sheet, { paragraphStyleId: 'Quote' });
    expect(ltr.style.bold).toBeUndefined();
    expect(ltr.style.fontSizePt).toBeUndefined();
    expect(ltr.cs).toMatchObject({ bold: true, italic: true, fontSizePt: 14 });
  });
});

// ===========================================================================
// 5. w:webHidden (§17.3.2.44)
// ===========================================================================

describe('Round 2: w:webHidden', () => {
  it('parses webHidden separately from vanish (hidden only in web/reflow view)', () => {
    const wh = parseRunProps(el('<w:rPr><w:webHidden/></w:rPr>'), undefined);
    expect(wh.webHidden).toBe('on');
    expect(wh.hidden).toBeUndefined();
    expect(parseRunProps(el('<w:rPr><w:webHidden w:val="0"/></w:rPr>'), undefined).webHidden).toBe('off');
    expect(parseRunProps(el('<w:rPr><w:vanish/><w:webHidden w:val="0"/></w:rPr>'), undefined).hidden).toBe('on');
    expect(parseRunProps(el('<w:rPr><w:vanish w:val="0"/><w:webHidden/></w:rPr>'), undefined).webHidden).toBe('on');
  });

  it('preserves web-hidden runs with style.webHidden=true so page layout shows TOC numbers while reflow hides them', () => {
    const p = paragraphs(parse({ body: `<w:p><w:r><w:t>seen </w:t></w:r><w:r><w:rPr><w:webHidden/></w:rPr><w:t>12</w:t></w:r><w:r><w:t> end</w:t></w:r></w:p>` }))[0];
    const runs = textRuns(p);
    expect(runs.map((r) => r.text)).toEqual(['seen ', '12', ' end']);
    expect(runs[0]?.style.webHidden).toBeUndefined();
    expect(runs[1]?.style.webHidden).toBe(true);
    expect(runs[2]?.style.webHidden).toBeUndefined();
  });

  it('inherits webHidden through a character style', () => {
    const styles = `<w:style w:type="character" w:styleId="Wh"><w:name w:val="Wh"/><w:rPr><w:webHidden/></w:rPr></w:style>`;
    const p = paragraphs(parse({ styles, body: `<w:p><w:r><w:rPr><w:rStyle w:val="Wh"/></w:rPr><w:t>14</w:t></w:r><w:r><w:t>kept</w:t></w:r></w:p>` }))[0];
    const runs = textRuns(p);
    expect(runs[0]?.text).toBe('14');
    expect(runs[0]?.style.webHidden).toBe(true);
    expect(runs[1]?.text).toBe('kept');
    expect(runs[1]?.style.webHidden).toBeUndefined();
  });
});

// ===========================================================================
// 6. Pattern shading tint blending (§17.3.1.31)
// ===========================================================================

describe('Round 2: w:shd pctNN blending', () => {
  const shd = (attrs: string) => parseShadingFill(el(`<w:shd ${attrs}/>`), undefined);
  const hex = (s: string | undefined): string | undefined => s?.toLowerCase();

  it('blends black over white by the percentage by default', () => {
    expect(hex(shd('w:val="pct50"'))).toBe('808080'); // round(255 * 0.5) = 128
    expect(hex(shd('w:val="pct10"'))).toBe('e6e6e6'); // round(255 * 0.9) = 230
    expect(hex(shd('w:val="pct25" w:color="auto" w:fill="auto"'))).toBe('bfbfbf'); // round(255 * 0.75) = 191
    expect(hex(shd('w:val="pct75"'))).toBe('404040'); // round(255 * 0.25) = 64
    expect(hex(shd('w:val="pct5"'))).toBe('f2f2f2');
    expect(hex(shd('w:val="pct95"'))).toBe('0d0d0d');
  });

  it('blends explicit foreground over explicit background per channel', () => {
    // fg FF0000, bg 0000FF at 20% -> r = 51, g = 0, b = 204
    expect(hex(shd('w:val="pct20" w:color="FF0000" w:fill="0000FF"'))).toBe('3300cc');
    // 12% (non-multiple-of-5 percentages are accepted)
    expect(hex(shd('w:val="pct12" w:color="FFFFFF" w:fill="000000"'))).toBe('1f1f1f'); // round(255*.12)=31
    // default background white
    expect(hex(shd('w:val="pct40" w:color="0000FF"'))).toBe('99' + '99' + 'ff');
  });

  it('resolves theme colours for both foreground and background', () => {
    const theme = {
      colors: { dk1: '000000', lt1: 'FFFFFF', accent1: 'FF0000', accent2: '0000FF' },
      majorFont: {},
      minorFont: {},
    } as unknown as Parameters<typeof parseShadingFill>[1];
    const out = parseShadingFill(el('<w:shd w:val="pct50" w:color="000000" w:themeColor="accent1" w:fill="000000" w:themeFill="accent2"/>'), theme);
    expect(hex(out)).toBe('800080');
  });

  it('paints w:color for solid shading and keeps clear / unknown patterns on w:fill', () => {
    expect(hex(shd('w:val="solid" w:color="00FF00" w:fill="FF0000"'))).toBe('00ff00');
    expect(hex(shd('w:val="solid" w:color="auto" w:fill="FFFF00"'))).toBe('ffff00');
    expect(hex(shd('w:val="clear" w:color="00FF00" w:fill="FF0000"'))).toBe('ff0000');
    expect(hex(shd('w:val="horzStripe" w:color="00FF00" w:fill="FF0000"'))).toBe('ff0000');
    expect(shd('w:val="nil" w:fill="FF0000"')).toBeUndefined();
    expect(shd('w:val="clear" w:fill="auto"')).toBeUndefined();
  });

  it('reaches paragraph, run and table-cell backgrounds', () => {
    const doc = parse({
      body: `${para('p', '<w:shd w:val="pct10"/>')}${para('r', '', '<w:shd w:val="pct50"/>')}<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:shd w:val="pct25" w:color="FF0000" w:fill="FFFFFF"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>`,
    });
    const [p, r] = paragraphs(doc);
    expect(p?.style.backgroundColor).toBe('#e6e6e6');
    expect(textRuns(r)[0]?.style.backgroundColor).toBe('#808080');
    expect(firstTable(doc).rows[0]?.cells[0]?.backgroundColor).toBe('#ffbfbf');
  });
});

// ===========================================================================
// 7. w:pPr/w:rPr inherited into list markers
// ===========================================================================

describe('Round 2: pPr/rPr layered beneath list marker style', () => {
  const numbering = `<w:abstractNum w:abstractNumId="0">
      <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:rPr><w:color w:val="C00000"/></w:rPr></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/></w:lvl>
      <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%3)"/><w:rPr><w:b w:val="0"/></w:rPr></w:lvl>
    </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const item = (ilvl: number, markRPr: string): string =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr>${markRPr === '' ? '' : `<w:rPr>${markRPr}</w:rPr>`}</w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;
  const listOf = (body: string) => paragraphs(parse({ body, numbering })).map((p) => p.list);

  it('supplies bold / italic / size where the level rPr is silent and lets the level win where explicit', () => {
    const [l] = listOf(item(0, '<w:b/><w:i/><w:sz w:val="28"/><w:color w:val="00FF00"/>'));
    expect(l?.markerStyle).toMatchObject({ bold: true, italic: true, fontSizePt: 14, color: '#c00000' });
  });

  it('creates a marker style for levels that have no rPr of their own', () => {
    const [l] = listOf(item(1, '<w:b/><w:color w:val="0000FF"/>'));
    expect(l?.markerStyle).toMatchObject({ bold: true, color: '#0000ff' });
  });

  it('keeps an explicit level-off toggle over the paragraph-mark value', () => {
    const [l] = listOf(item(2, '<w:b/><w:i/>'));
    expect(l?.markerStyle?.bold).toBeUndefined();
    expect(l?.markerStyle?.italic).toBe(true);
  });

  it('is unchanged when the paragraph mark has no rPr, and never affects non-list paragraphs', () => {
    const [plain] = listOf(item(0, ''));
    expect(plain?.markerStyle).toEqual({ color: '#c00000' });
    const [p] = paragraphs(parse({ body: para('no list', '<w:rPr><w:b/></w:rPr>'), numbering }));
    expect(p?.list).toBeUndefined();
  });

  it('ignores a paragraph-mark rStyle reference and leaves the text runs untouched', () => {
    const doc = parse({ body: item(0, '<w:rStyle w:val="Missing"/><w:i/>'), numbering });
    const p = paragraphs(doc)[0];
    expect(p?.list?.markerStyle).toMatchObject({ italic: true, color: '#c00000' });
    expect(textRuns(p)[0]?.style.italic).toBeUndefined();
  });
});
