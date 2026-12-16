import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseAdditionalCharacteristics,
  parseBibliographySources,
  parseCustomXmlItemProps,
  BIBLIOGRAPHY_NS,
} from '../src/formats/docx/bibliography.js';
import { parseFramePr, parseRuby, parseRubyPr, type RubyProperties } from '../src/formats/docx/body.js';
import { parseDocx } from '../src/formats/docx/index.js';
import {
  HTML_PARAGRAPH_AUTO_SPACING_PT,
  parseParagraphProps,
  parseSettings,
} from '../src/formats/docx/styles.js';
import { parseXml } from '../src/xml/parser.js';
import type { FlowDocumentIR, InlineNode, ParagraphBlock, RubyNode, TextRunNode } from '../src/ir/types.js';
import { readArchive } from '../src/archive/zip.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const DS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';
const AC = 'http://schemas.openxmlformats.org/officeDocument/2006/characteristics';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const GUID = '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}';

interface DocxParts {
  readonly body: string;
  readonly styles?: string;
  readonly settings?: string;
  readonly extra?: Record<string, string>;
  readonly extraRels?: string;
  readonly extraOverrides?: string;
}

function makeDocx(parts: DocxParts): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${parts.extraOverrides ?? ''}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(
      `${XML}<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${parts.body}<w:sectPr/></w:body></w:document>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="${R}/settings" Target="settings.xml"/>${parts.extraRels ?? ''}</Relationships>`,
    ),
    'word/styles.xml': strToU8(`${XML}<w:styles xmlns:w="${W}">${parts.styles ?? ''}</w:styles>`),
    'word/settings.xml': strToU8(`${XML}<w:settings xmlns:w="${W}">${parts.settings ?? ''}</w:settings>`),
  };
  for (const [path, xml] of Object.entries(parts.extra ?? {})) files[path] = strToU8(xml);
  return zipSync(files);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph'));
}

function allInlines(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.kind === 'hyperlink') out.push(...allInlines(n.children));
    else if (n.kind === 'ruby') out.push(...allInlines(n.base));
  }
  return out;
}

function rubies(doc: FlowDocumentIR): Array<RubyNode & RubyProperties> {
  return paragraphs(doc)
    .flatMap((p) => allInlines(p.children))
    .filter((n): n is RubyNode & RubyProperties => n.kind === 'ruby');
}

const BIB_XML = `${XML}<b:Sources xmlns:b="${BIBLIOGRAPHY_NS}" SelectedStyle="APA.XSL" StyleName="APA">
  <b:Source>
    <b:Tag>Smi20</b:Tag>
    <b:SourceType>Book</b:SourceType>
    <b:Title>Visible Saints</b:Title>
    <b:Year>2020</b:Year>
    <b:Author>
      <b:Author>
        <b:NameList>
          <b:Person><b:Last>Smith</b:Last><b:First>John</b:First><b:Middle>Q</b:Middle></b:Person>
          <b:Person><b:Last>Doe</b:Last><b:First>Jane</b:First></b:Person>
        </b:NameList>
      </b:Author>
    </b:Author>
  </b:Source>
  <b:Source>
    <b:Tag>Art21</b:Tag>
    <b:SourceType>JournalArticle</b:SourceType>
    <b:Title>Second Title</b:Title>
    <b:Year>2021</b:Year>
  </b:Source>
</b:Sources>`;

describe('Wave 21B: shared bibliography and custom XML', () => {
  it('parseBibliographySources reads b:Sources from customXml/item*.xml', () => {
    const bytes = makeDocx({
      body: '<w:p><w:r><w:t>x</w:t></w:r></w:p>',
      extraRels: `<Relationship Id="rIdCx" Type="${R}/customXml" Target="../customXml/item1.xml"/>`,
      extra: { 'customXml/item1.xml': BIB_XML },
    });
    const sources = parseBibliographySources(readArchive(bytes));
    expect(sources).toEqual([
      {
        tag: 'Smi20',
        sourceType: 'Book',
        title: 'Visible Saints',
        authors: ['Smith, John Q', 'Doe, Jane'],
        year: '2020',
      },
      { tag: 'Art21', sourceType: 'JournalArticle', title: 'Second Title', year: '2021' },
    ]);
  });

  it('wires non-empty bibliographySources onto document metadata', () => {
    const doc = parseDocx(
      makeDocx({
        body: '<w:p><w:r><w:t>cite</w:t></w:r></w:p>',
        extra: { 'customXml/item1.xml': BIB_XML },
      }),
    );
    expect(doc.metadata.bibliographySources).toEqual([
      {
        tag: 'Smi20',
        sourceType: 'Book',
        title: 'Visible Saints',
        authors: ['Smith, John Q', 'Doe, Jane'],
        year: '2020',
      },
      { tag: 'Art21', sourceType: 'JournalArticle', title: 'Second Title', year: '2021' },
    ]);
  });

  it('omits metadata.bibliographySources when no Sources part is present', () => {
    const doc = parseDocx(makeDocx({ body: '<w:p><w:r><w:t>x</w:t></w:r></w:p>' }));
    expect(doc.metadata.bibliographySources).toBeUndefined();
  });

  it('parseCustomXmlItemProps reads ds:itemID and schemaRef URIs (ECMA-376 §22.5)', () => {
    const parsed = parseCustomXmlItemProps(
      `${XML}<ds:datastoreItem xmlns:ds="${DS}" ds:itemID="${GUID}">
        <ds:schemaRefs>
          <ds:schemaRef ds:uri="http://example.com/emp"/>
          <ds:schemaRef ds:uri="http://example.com/other"/>
        </ds:schemaRefs>
      </ds:datastoreItem>`,
    );
    expect(parsed.itemID).toBe(GUID);
    expect(parsed.schemaRefs).toEqual(['http://example.com/emp', 'http://example.com/other']);
  });

  it('parseAdditionalCharacteristics reads ac:characteristic tuples (ECMA-376 §22.7)', () => {
    const chars = parseAdditionalCharacteristics(
      `${XML}<ac:additionalCharacteristics xmlns:ac="${AC}">
        <ac:characteristic name="numColumns" relation="ge" val="0"/>
        <ac:characteristic name="numRows" relation="le" val="1048576" vocabulary="http://example.com/vocab"/>
        <ac:characteristic relation="eq" val="1"/>
      </ac:additionalCharacteristics>`,
    );
    expect(chars).toEqual([
      { name: 'numColumns', relation: 'ge', val: '0' },
      { name: 'numRows', relation: 'le', val: '1048576', vocabulary: 'http://example.com/vocab' },
    ]);
  });
});

describe('Wave 21B: WML compat flags', () => {
  const settingsXml = (inner: string) => parseXml(`<w:settings xmlns:w="${W}">${inner}</w:settings>`, 'settings.xml');

  it('parseSettings exposes compatibilityMode and legacy boolean flags without changing auto-spacing', () => {
    const parsed = parseSettings(
      settingsXml(`<w:compat>
        <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="14"/>
        <w:useSingleBorderforContiguousCells/>
        <w:balanceSingleByteDoubleByteWidth/>
        <w:spaceForUL/>
        <w:ulTrailSpace/>
        <w:doNotExpandShiftReturn/>
        <w:suppressTopSpacing/>
        <w:suppressSpBfAfterPgBrk/>
        <w:autoSpaceLikeWord95/>
      </w:compat>`),
    );
    expect(parsed.compatibilityMode).toBe(14);
    expect(parsed.compat).toEqual({
      useSingleBorderforContiguousCells: true,
      balanceSingleByteDoubleByteWidth: true,
      spaceForUL: true,
      ulTrailSpace: true,
      doNotExpandShiftReturn: true,
      suppressTopSpacing: true,
      suppressSpBfAfterPgBrk: true,
      autoSpaceLikeWord95: true,
    });
  });

  it('treats duplicate compatibilityMode rows as last-wins and ignores off toggles', () => {
    const parsed = parseSettings(
      settingsXml(`<w:compat>
        <w:compatSetting w:name="compatibilityMode" w:val="12"/>
        <w:compatSetting w:name="compatibilityMode" w:val="15"/>
        <w:useSingleBorderforContiguousCells w:val="0"/>
        <w:noLeading/>
      </w:compat>`),
    );
    expect(parsed.compatibilityMode).toBe(15);
    expect(parsed.compat).toEqual({ noLeading: true });
  });

  it('wires compatibilityMode and extra flags onto the parsed document', () => {
    const doc = parseDocx(
      makeDocx({
        settings: `<w:compat>
          <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="11"/>
          <w:useSingleBorderforContiguousCells/>
          <w:doNotExpandShiftReturn/>
          <w:suppressSpBfAfterPgBrk/>
        </w:compat>`,
        body: `<w:p><w:pPr><w:spacing w:beforeAutospacing="1" w:afterAutospacing="1"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`,
      }),
    );
    expect(doc.compatibilityMode).toBe(11);
    expect(doc.compat).toMatchObject({
      useSingleBorderforContiguousCells: true,
      doNotExpandShiftReturn: true,
      suppressSpBfAfterPgBrk: true,
    });
    expect(paragraphs(doc)[0]?.style).toMatchObject({
      spaceBeforePt: HTML_PARAGRAPH_AUTO_SPACING_PT,
      spaceAfterPt: HTML_PARAGRAPH_AUTO_SPACING_PT,
    });
  });

  it('does not invent a compat object when only compatibilityMode is present', () => {
    const doc = parseDocx(
      makeDocx({
        settings: `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="x" w:val="15"/></w:compat>`,
        body: '<w:p/>',
      }),
    );
    expect(doc.compatibilityMode).toBe(15);
    expect(doc.compat).toBeUndefined();
  });
});

describe('Wave 21B: East-Asian ruby', () => {
  const rubyXml = (align: string, extra = '') =>
    parseXml(
      `<w:ruby xmlns:w="${W}"><w:rubyPr><w:rubyAlign w:val="${align}"/><w:hps w:val="12"/><w:hpsRaise w:val="20"/><w:hpsBaseText w:val="24"/><w:lid w:val="ja-JP"/>${extra}</w:rubyPr><w:rt><w:r><w:t>にほん</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>日本</w:t></w:r></w:rubyBase></w:ruby>`,
      'ruby.xml',
    );

  it('parseRubyPr preserves rubyAlign, hps, hpsRaise, hpsBaseText, and lid', () => {
    for (const align of ['center', 'distributeLetter', 'distributeSpace', 'left', 'right', 'rightVertical'] as const) {
      expect(parseRuby(rubyXml(align))).toEqual({
        rubyAlign: align,
        hps: 12,
        hpsRaise: 20,
        hpsBaseText: 24,
        lid: 'ja-JP',
      });
    }
    expect(parseRubyPr(rubyXml('bogus')).rubyAlign).toBeUndefined();
  });

  it('parseDocx keeps RubyNode base/annotation invariants and attaches rubyPr extras', () => {
    const doc = parseDocx(
      makeDocx({
        body: `<w:p><w:r><w:ruby>
          <w:rubyPr><w:rubyAlign w:val="distributeSpace"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/><w:hpsBaseText w:val="22"/><w:lid w:val="ja-JP"/></w:rubyPr>
          <w:rt><w:r><w:t>かん</w:t></w:r><w:r><w:t>じ</w:t></w:r></w:rt>
          <w:rubyBase><w:r><w:rPr><w:b/></w:rPr><w:t>漢</w:t></w:r><w:r><w:t>字</w:t></w:r></w:rubyBase>
        </w:ruby></w:r></w:p>`,
      }),
    );
    const ruby = rubies(doc)[0];
    expect(ruby).toBeDefined();
    expect(ruby!.kind).toBe('ruby');
    expect(ruby!.annotation).toBe('かんじ');
    const base = ruby!.base.filter((n): n is TextRunNode => n.kind === 'text');
    expect(base.map((b) => b.text)).toEqual(['漢', '字']);
    expect(base[0]!.style.bold).toBe(true);
    expect(ruby).toMatchObject({
      rubyAlign: 'distributeSpace',
      hps: 10,
      hpsRaise: 18,
      hpsBaseText: 22,
      lid: 'ja-JP',
    });
  });
});

describe('Wave 21B: frames / drop-caps', () => {
  const frame = (attrs: string) =>
    parseXml(`<w:framePr xmlns:w="${W}" ${attrs}/>`, 'framePr.xml');

  it('parseFramePr reads dropCap, lines (default 3), wrap, anchors, and gaps', () => {
    expect(parseFramePr(frame('w:dropCap="drop" w:wrap="around" w:hAnchor="text" w:vAnchor="text"'))).toMatchObject({
      dropCap: 'drop',
      dropCapLines: 3,
      wrap: 'around',
      hAnchor: 'text',
      vAnchor: 'text',
    });
    expect(parseFramePr(frame('w:dropCap="margin" w:lines="4" w:w="1440" w:h="720" w:hSpace="120" w:vSpace="80"'))).toMatchObject({
      dropCap: 'margin',
      lines: 4,
      dropCapLines: 4,
      w: 1440,
      h: 720,
      hSpace: 120,
      vSpace: 80,
    });
    expect(parseFramePr(frame('w:dropCap="none" w:lines="3"'))?.dropCapLines).toBeUndefined();
    expect(parseFramePr(frame('w:dropCap="drop" w:lines="0"'))?.dropCapLines).toBe(3);
  });

  it('preserves existing dropCapLines IR behaviour through parseDocx', () => {
    const lines = (attrs: string): number | undefined =>
      paragraphs(parseDocx(makeDocx({ body: `<w:p><w:pPr><w:framePr ${attrs}/></w:pPr><w:r><w:t>D</w:t></w:r></w:p>` })))[0]
        ?.style.dropCapLines;
    expect(lines('w:dropCap="drop" w:lines="2" w:wrap="around" w:vAnchor="text" w:hAnchor="text"')).toBe(2);
    expect(lines('w:dropCap="margin" w:lines="4"')).toBe(4);
    expect(lines('w:dropCap="drop"')).toBe(3);
    expect(lines('w:dropCap="drop" w:lines="0"')).toBe(3);
    expect(lines('w:dropCap="none" w:lines="3"')).toBeUndefined();
  });

  it('style-inherited drop caps still resolve to dropCapLines=3', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="DropCap"><w:name w:val="Drop Cap"/><w:pPr><w:framePr w:dropCap="drop" w:lines="3"/></w:pPr></w:style>`;
    const doc = parseDocx(
      makeDocx({
        styles,
        body: `<w:p><w:pPr><w:pStyle w:val="DropCap"/></w:pPr><w:r><w:t>D</w:t></w:r></w:p>`,
      }),
    );
    expect(paragraphs(doc)[0]?.style.dropCapLines).toBe(3);
    const pPr = parseXml(
      `<w:pPr xmlns:w="${W}"><w:framePr w:dropCap="drop" w:wrap="around" w:hAnchor="margin" w:vAnchor="page"/></w:pPr>`,
      'pPr.xml',
    );
    expect(parseParagraphProps(pPr, undefined).dropCapLines).toBe(3);
    expect(parseFramePr(pPr)).toMatchObject({ dropCap: 'drop', wrap: 'around', hAnchor: 'margin', vAnchor: 'page', dropCapLines: 3 });
  });
});
