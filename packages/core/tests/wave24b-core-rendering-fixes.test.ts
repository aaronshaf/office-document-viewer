import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type InlineNode, type ParagraphBlock } from '../src/index.js';
import { convertOMath } from '../src/formats/docx/math.js';
import { parseXml } from '../src/xml/parser.js';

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

function plain(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === 'text') return n.text;
      if (n.kind === 'field') return n.fallbackText;
      if (n.kind === 'hyperlink') return plain(n.children);
      return '';
    })
    .join('');
}

const complexField = (instr: string, cached: string): string =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${
    cached === '' ? '' : `<w:r><w:t xml:space="preserve">${cached}</w:t></w:r>`
  }<w:r><w:fldChar w:fldCharType="end"/></w:r>`;

describe('Wave 24B: DOCX run whitespace adjacent to fields and hyperlinks', () => {
  it('keeps spaces around PAGE / NUMPAGES so a footer is "Page 5 of 19" not "Page5of19"', () => {
    const body = `<w:p>
      <w:r><w:t xml:space="preserve">Page </w:t></w:r>
      ${complexField('PAGE', '5')}
      <w:r><w:t xml:space="preserve"> of </w:t></w:r>
      ${complexField('NUMPAGES', '19')}
    </w:p>`;
    expect(plain(para(parse(body)).children)).toBe('Page 5 of 19');
  });

  it('keeps trailing spaces in xml:space=preserve runs immediately before w:hyperlink ("6  Security")', () => {
    const body = `<w:p>
      <w:r><w:t xml:space="preserve">6  </w:t></w:r>
      <w:hyperlink r:id="rIdL"><w:r><w:t>Security</w:t></w:r></w:hyperlink>
    </w:p>`;
    const rel = `<Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/security" TargetMode="External"/>`;
    const kids = para(parse(body, {}, rel)).children;
    expect(kids[0]).toMatchObject({ kind: 'text', text: '6  ' });
    expect(kids[1]?.kind).toBe('hyperlink');
    expect(plain(kids)).toBe('6  Security');
  });

  it('keeps a space-only run between a field and following text', () => {
    const body = `<w:p>
      ${complexField('PAGE', '7')}
      <w:r><w:t xml:space="preserve"> </w:t></w:r>
      <w:r><w:t>notes</w:t></w:r>
    </w:p>`;
    expect(plain(para(parse(body)).children)).toBe('7 notes');
  });

  it('keeps fldSimple PAGE/NUMPAGES spaces in "Page N of M"', () => {
    const body = `<w:p>
      <w:r><w:t xml:space="preserve">Page </w:t></w:r>
      <w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple>
      <w:r><w:t xml:space="preserve"> of </w:t></w:r>
      <w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>8</w:t></w:r></w:fldSimple>
    </w:p>`;
    expect(plain(para(parse(body)).children)).toBe('Page 3 of 8');
  });
});

describe('Wave 24B: explicit w:u w:val="none" on runs', () => {
  it('emits underline: "none" for a direct w:u none with no character style (hyperlink inner run)', () => {
    const body = `<w:p>
      <w:hyperlink r:id="rIdL">
        <w:r><w:rPr><w:u w:val="none"/></w:rPr><w:t>plain</w:t></w:r>
      </w:hyperlink>
    </w:p>`;
    const rel = `<Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/x" TargetMode="External"/>`;
    const link = para(parse(body, {}, rel)).children[0];
    expect(link?.kind).toBe('hyperlink');
    if (link?.kind !== 'hyperlink') throw new Error('expected hyperlink');
    const run = link.children.find((c) => c.kind === 'text');
    expect(run?.kind === 'text' ? run.style.underline : undefined).toBe('none');
  });

  it('does not invent underline: none when w:u is absent', () => {
    const body = `<w:p><w:r><w:t>plain</w:t></w:r></w:p>`;
    const run = para(parse(body)).children[0];
    expect(run?.kind === 'text' ? run.style.underline : 'missing').toBeUndefined();
  });
});

describe('Wave 24B: OMML em-space and infix operator tokenization', () => {
  const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';

  function mathOf(ommlInner: string) {
    const el = parseXml(`<m:oMath xmlns:m="${M_NS}">${ommlInner}</m:oMath>`);
    return convertOMath(el, 'inline');
  }

  it('preserves U+2003 em-space from m:t as mtext so equation numbers do not collide with the bar', () => {
    const omml = `<m:r><m:t>\u2003(3)</m:t></m:r>`;
    const { mathml, fallbackText } = mathOf(omml);
    expect(mathml).toContain('<mtext>\u2003</mtext>');
    expect(mathml).toContain('<mo>(</mo>');
    expect(fallbackText).toContain('\u2003');
    expect(fallbackText).toContain('(3)');
  });

  it('tokenizes +c as a standalone infix <mo>+</mo> followed by <mi>c</mi>', () => {
    const { mathml } = mathOf(`<m:r><m:t>+c</m:t></m:r>`);
    expect(mathml).toContain('<mo>+</mo><mi>c</mi>');
    expect(mathml).not.toContain('<mi>+c</mi>');
    expect(mathml).not.toContain('<mtext>+c</mtext>');
  });

  it('tokenizes μ_y+c₁ with + as its own <mo>, not glued to the following operand', () => {
    const { mathml } = mathOf(`<m:sSub><m:e><m:r><m:t>μ</m:t></m:r></m:e><m:sub><m:r><m:t>y</m:t></m:r></m:sub></m:sSub><m:r><m:t>+c</m:t></m:r><m:sSub><m:e/><m:sub><m:r><m:t>1</m:t></m:r></m:sub></m:sSub>`);
    expect(mathml).toMatch(/<\/msub><mo>\+<\/mo><mi>c<\/mi>/);
    expect(mathml).toContain('<mo>+</mo>');
    expect(mathml).toContain('<mi>c</mi>');
  });

  it.each(['+', '-', '−', '=', '×', '·'] as const)('emits infix %s as a lone <mo>', (op) => {
    const { mathml } = mathOf(`<m:r><m:t>a${op}b</m:t></m:r>`);
    expect(mathml).toContain(`<mi>a</mi><mo>${op}</mo><mi>b</mi>`);
  });
});
