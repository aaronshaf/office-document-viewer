import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type InlineNode, type ParagraphBlock, type TableBlock } from '../../src/index.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

function makeDocx(bodyInner: string, extra: Record<string, Uint8Array> = {}, docRelsExtra = ''): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:m="${M}">
  <w:body>
    ${bodyInner}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
${docRelsExtra}
</Relationships>`;

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    ...extra,
  });
}


function parse(body: string, extra: Record<string, Uint8Array> = {}, rels = ''): FlowDocumentIR {
  const doc = parseDocument(makeDocx(body, extra, rels));
  if (doc.kind !== 'flow') throw new Error('expected flow');
  return doc;
}

function para(doc: FlowDocumentIR, i = 0): ParagraphBlock {
  const b = doc.sections[0]?.blocks[i];
  if (b?.kind !== 'paragraph') throw new Error('expected paragraph');
  return b;
}

function table(doc: FlowDocumentIR): TableBlock {
  const b = doc.sections[0]?.blocks.find((x) => x.kind === 'table');
  if (b?.kind !== 'table') throw new Error('expected table');
  return b;
}

const mr = (t: string, extra = ''): string => `<m:r>${extra}<m:t>${t}</m:t></m:r>`;
const mathOf = (doc: FlowDocumentIR, i = 0): Extract<InlineNode, { kind: 'math' }> => {
  const n = para(doc).children.filter((c) => c.kind === 'math')[i];
  if (n?.kind !== 'math') throw new Error('expected math');
  return n;
};

describe('OMML -> MathML', () => {
  it('converts the quadratic formula', () => {
    const omml = `<m:oMathPara><m:oMath>${mr('x=')}<m:f><m:num>${mr('-b±')}<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>
      <m:sSup><m:e>${mr('b')}</m:e><m:sup>${mr('2')}</m:sup></m:sSup>${mr('-4ac')}</m:e></m:rad></m:num><m:den>${mr('2a')}</m:den></m:f></m:oMath></m:oMathPara>`;
    const doc = parse(`<w:p>${omml}</w:p>`);
    const math = mathOf(doc);
    expect(math.display).toBe('block');
    expect(math.mathml.startsWith('<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">')).toBe(true);
    expect(math.mathml).toContain('<mfrac>');
    expect(math.mathml).toContain('<msqrt>');
    expect(math.mathml).toContain('<msup>');
    expect(math.mathml).toContain('<mo>±</mo>');
    expect(math.mathml).toContain('<mn>4</mn>');
    expect(math.fallbackText).toBe('x=(-b±√(b²-4ac))/2a');
  });

  it('converts inline math, nary integral, matrix and delimiters', () => {
    const integral = `<m:oMath><m:nary><m:naryPr><m:chr m:val="∫"/></m:naryPr><m:sub>${mr('0')}</m:sub><m:sup>${mr('1')}</m:sup><m:e>${mr('x')}</m:e></m:nary></m:oMath>`;
    const sum = `<m:oMath><m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${mr('i=1')}</m:sub><m:sup>${mr('n')}</m:sup><m:e>${mr('i')}</m:e></m:nary></m:oMath>`;
    const matrix = `<m:oMath><m:d><m:e><m:m><m:mr><m:e>${mr('1')}</m:e><m:e>${mr('2')}</m:e></m:mr><m:mr><m:e>${mr('3')}</m:e><m:e>${mr('4')}</m:e></m:mr></m:m></m:e></m:d></m:oMath>`;
    const doc = parse(`<w:p><w:r><w:t>A</w:t></w:r>${integral}${sum}${matrix}</w:p>`);
    const [i, s, m] = [mathOf(doc, 0), mathOf(doc, 1), mathOf(doc, 2)];
    expect(i.display).toBe('inline');
    expect(i.mathml).toContain('<msubsup><mo>∫</mo>');
    expect(s.mathml).toContain('<munderover><mo>∑</mo>');
    expect(m.mathml).toContain('<mtable><mtr><mtd>');
    expect(m.mathml).toContain('<mo>(</mo>');
    expect(m.mathml.match(/<mtr>/g)).toHaveLength(2);
    expect(m.mathml.match(/<mtd>/g)).toHaveLength(4);
  });

  it('escapes markup inside m:t (XSS)', () => {
    const doc = parse(`<w:p><m:oMath>${mr('&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;')}</m:oMath></w:p>`);
    const { mathml } = mathOf(doc);
    expect(mathml).not.toContain('<script');
    expect(mathml).toContain('&lt;');
    expect(mathml).toContain('&gt;');
    expect(mathml).toContain('&amp;');
    expect(mathml).toContain('&quot;');
    expect(mathml.replace(/<\/?(math|mrow|mi|mo|mn|mtext)\b[^>]*>/g, '')).not.toMatch(/[<>]/);
  });

  it('emits top-level m:oMathPara as a math paragraph', () => {
    const doc = parse(`<m:oMathPara><m:oMath>${mr('E=mc')}<m:sSup><m:e/><m:sup>${mr('2')}</m:sup></m:sSup></m:oMath></m:oMathPara>`);
    expect(para(doc).children[0]?.kind).toBe('math');
  });
});

describe('Tracked changes and comments', () => {
  it('tags w:ins and w:del (w:delText) runs and reads comments.xml', () => {
    const body = `<w:p><w:r><w:t xml:space="preserve">Keep </w:t></w:r>
      <w:ins w:id="1" w:author="Ann" w:date="2024-01-02T03:04:00Z"><w:r><w:t>added</w:t></w:r></w:ins>
      <w:del w:id="2" w:author="Bob" w:date="2024-02-03T00:00:00Z"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>`;
    const comments = `<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="${W}">
      <w:comment w:id="0" w:author="Carol" w:date="2024-03-04T00:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment></w:comments>`;
    const doc = parse(body, { 'word/comments.xml': strToU8(comments) });
    const kids = para(doc).children;
    const text = kids.filter((k) => k.kind === 'text');
    expect(text.map((t) => t.text)).toEqual(['Keep ', 'added', 'removed']);
    expect(text[0]?.revision).toBeUndefined();
    expect(text[1]?.revision).toEqual({ kind: 'ins', author: 'Ann', date: '2024-01-02T03:04:00Z' });
    expect(text[2]?.revision).toEqual({ kind: 'del', author: 'Bob', date: '2024-02-03T00:00:00Z' });
    expect(doc.comments?.['0']).toEqual({ id: '0', author: 'Carol', date: '2024-03-04T00:00:00Z', text: 'First\nSecond' });
  });

  it('omits comments when no comments part exists', () => {
    expect(parse('<w:p><w:r><w:t>x</w:t></w:r></w:p>').comments).toBeUndefined();
  });
});

describe('DOCX table P1', () => {
  const cell = (t: string, tcPr = ''): string => `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;

  it('parses pct width, alignment and indent', () => {
    const doc = parse(`<w:tbl><w:tblPr><w:tblW w:w="2500" w:type="pct"/><w:jc w:val="center"/><w:tblInd w:w="720" w:type="dxa"/></w:tblPr>
      <w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${cell('a')}</w:tr></w:tbl>`);
    const t = table(doc);
    expect(t.widthPct).toBe(50);
    expect(t.widthPt).toBeUndefined();
    expect(t.alignment).toBe('center');
    expect(t.indentPt).toBe(36);
  });

  it('clamps pct, keeps dxa width, accepts tblJc/end', () => {
    const t1 = table(parse(`<w:tbl><w:tblPr><w:tblW w:w="9999" w:type="pct"/><w:tblJc w:val="end"/></w:tblPr><w:tblGrid><w:gridCol w:w="1"/></w:tblGrid><w:tr>${cell('a')}</w:tr></w:tbl>`));
    expect(t1.widthPct).toBe(100);
    expect(t1.alignment).toBe('right');
    const t2 = table(parse(`<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr>${cell('a')}</w:tr></w:tbl>`));
    expect(t2.widthPt).toBe(200);
    expect(t2.widthPct).toBeUndefined();
  });

  const styles = `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W}">
    <w:style w:type="table" w:styleId="TS"><w:name w:val="TS"/>
      <w:tblPr><w:tblBorders><w:insideH w:val="single" w:sz="4" w:color="000000"/></w:tblBorders></w:tblPr>
      <w:tblStylePr w:type="firstRow"><w:tcPr><w:shd w:val="clear" w:fill="FF0000"/><w:tcBorders><w:bottom w:val="single" w:sz="24" w:color="00FF00"/></w:tcBorders></w:tcPr></w:tblStylePr>
      <w:tblStylePr w:type="lastRow"><w:tcPr><w:shd w:val="clear" w:fill="0000FF"/></w:tcPr></w:tblStylePr>
    </w:style></w:styles>`;
  const withStyles = { 'word/styles.xml': strToU8(styles) };

  it('applies cnfStyle bitmask from the cell and row', () => {
    const look = '<w:tblLook w:val="0000"/>'; // no computed conditional formatting
    const doc = parse(
      `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/>${look}</w:tblPr><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid>
        <w:tr>${cell('a', '<w:cnfStyle w:val="100000000000"/>')}</w:tr>
        <w:tr><w:trPr><w:cnfStyle w:val="010000000000"/></w:trPr>${cell('b')}</w:tr>
        <w:tr>${cell('c')}</w:tr></w:tbl>`,
      withStyles,
    );
    const rows = table(doc).rows;
    expect(rows[0]?.cells[0]?.backgroundColor).toMatch(/ff0000/i);
    expect(rows[1]?.cells[0]?.backgroundColor).toMatch(/0000ff/i);
    expect(rows[2]?.cells[0]?.backgroundColor).toBeUndefined();
  });

  it('direct tblBorders beat tblStylePr conditional borders, tcBorders beat both', () => {
    const doc = parse(
      `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/><w:tblBorders><w:insideH w:val="single" w:sz="8" w:color="123456"/></w:tblBorders><w:tblLook w:val="0020"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/></w:tblGrid>
        <w:tr>${cell('a')}${cell('b', '<w:tcBorders><w:bottom w:val="single" w:sz="16" w:color="ABCDEF"/></w:tcBorders>')}</w:tr>
        <w:tr>${cell('c')}${cell('d')}</w:tr></w:tbl>`,
      withStyles,
    );
    const first = table(doc).rows[0]?.cells;
    expect(first?.[0]?.borders?.bottom?.color?.toLowerCase()).toContain('123456');
    expect(first?.[1]?.borders?.bottom?.color?.toLowerCase()).toContain('abcdef');
  });

  it('style conditional borders still apply when no direct tblBorders exist', () => {
    const doc = parse(
      `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/><w:tblLook w:val="0020"/></w:tblPr><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid>
        <w:tr>${cell('a')}</w:tr><w:tr>${cell('b')}</w:tr></w:tbl>`,
      withStyles,
    );
    expect(table(doc).rows[0]?.cells[0]?.borders?.bottom?.color?.toLowerCase()).toContain('00ff00');
  });
});

describe('DOCX tab stops', () => {
  it('parses a right-aligned dot leader (TOC pattern) and drops clear stops', () => {
    const doc = parse(`<w:p><w:pPr><w:tabs><w:tab w:val="clear" w:pos="720"/><w:tab w:val="right" w:leader="dot" w:pos="9350"/><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>
      <w:r><w:t>Chapter</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>1</w:t></w:r></w:p>`);
    expect(para(doc).style.tabStops).toEqual([
      { positionPt: 72, alignment: 'left' },
      { positionPt: 467.5, alignment: 'right', leader: 'dot' },
    ]);
  });

  it('clear in a paragraph cancels a stop inherited from its style', () => {
    const styles = `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="T"><w:name w:val="T"/>
      <w:pPr><w:tabs><w:tab w:val="center" w:pos="2000"/><w:tab w:val="right" w:leader="hyphen" w:pos="8000"/></w:tabs></w:pPr></w:style></w:styles>`;
    const doc = parse(`<w:p><w:pPr><w:pStyle w:val="T"/><w:tabs><w:tab w:val="clear" w:pos="2000"/></w:tabs></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`, {
      'word/styles.xml': strToU8(styles),
    });
    expect(para(doc).style.tabStops).toEqual([{ positionPt: 400, alignment: 'right', leader: 'hyphen' }]);
  });
});
