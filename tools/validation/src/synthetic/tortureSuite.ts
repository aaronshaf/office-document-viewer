import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync } from 'fflate';

import { TINY_PNG, type SyntheticFixture } from './docxBuilder.js';

/**
 * "Complicated Rendering Torture Corpus": hand-assembled OOXML packages that stress the style
 * cascade, nested tables, lists, bidi/multilingual text and multi-section pagination, plus a
 * realistic 3-slide PowerPoint deck. Raw XML on purpose: the declarative builder cannot express
 * these constructs.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const repoRoot = join(packageRoot, '../..');

const NS_W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ───────────────────────────── DOCX assembly ─────────────────────────────

interface DocxParts {
  readonly body: string;
  readonly sectPrFinal: string;
  readonly styles: string;
  readonly numbering?: string;
  readonly footnotes?: string;
  readonly headers?: Readonly<Record<string, string>>; // rId-less name -> paragraphs xml (header-<name>.xml)
  readonly footers?: Readonly<Record<string, string>>;
  readonly title: string;
  readonly media?: boolean;
  readonly hyperlinks?: Readonly<Record<string, string>>; // rId -> url
}

function themeXml(): string {
  return `${XML_HEAD}<a:theme xmlns:a="${A_NS}" name="Torture"><a:themeElements>
<a:clrScheme name="Torture"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="1F3864"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="70AD47"/></a:accent3>
<a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="A5A5A5"/></a:accent6>
<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
<a:fontScheme name="Torture"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
<a:fmtScheme name="Torture"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`;
}

function assembleDocx(p: DocxParts): Uint8Array {
  const rels: string[] = [
    `<Relationship Id="rIdSty" Type="${REL_NS}/styles" Target="styles.xml"/>`,
    `<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/>`,
  ];
  const overrides: string[] = [
    ['word/document.xml', 'wordprocessingml.document.main'],
    ['word/styles.xml', 'wordprocessingml.styles'],
  ].map(([n, t]) => `<Override PartName="/${n}" ContentType="application/vnd.openxmlformats-officedocument.${t}+xml"/>`);
  overrides.push('<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>');
  overrides.push('<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>');

  const parts: Record<string, Uint8Array> = {};
  if (p.numbering !== undefined) {
    rels.push(`<Relationship Id="rIdNum" Type="${REL_NS}/numbering" Target="numbering.xml"/>`);
    overrides.push('<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>');
    parts['word/numbering.xml'] = strToU8(p.numbering);
  }
  if (p.footnotes !== undefined) {
    rels.push(`<Relationship Id="rIdFn" Type="${REL_NS}/footnotes" Target="footnotes.xml"/>`);
    overrides.push('<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>');
    parts['word/footnotes.xml'] = strToU8(p.footnotes);
  }
  for (const [name, xml] of Object.entries(p.headers ?? {})) {
    rels.push(`<Relationship Id="rIdH${name}" Type="${REL_NS}/header" Target="header-${name}.xml"/>`);
    overrides.push(`<Override PartName="/word/header-${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`);
    parts[`word/header-${name}.xml`] = strToU8(`${XML_HEAD}<w:hdr ${NS_W}>${xml}</w:hdr>`);
  }
  for (const [name, xml] of Object.entries(p.footers ?? {})) {
    rels.push(`<Relationship Id="rIdF${name}" Type="${REL_NS}/footer" Target="footer-${name}.xml"/>`);
    overrides.push(`<Override PartName="/word/footer-${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`);
    parts[`word/footer-${name}.xml`] = strToU8(`${XML_HEAD}<w:ftr ${NS_W}>${xml}</w:ftr>`);
  }
  for (const [id, url] of Object.entries(p.hyperlinks ?? {})) {
    rels.push(`<Relationship Id="${id}" Type="${REL_NS}/hyperlink" Target="${xmlEscape(url)}" TargetMode="External"/>`);
  }
  if (p.media === true) {
    rels.push(`<Relationship Id="rIdImg" Type="${REL_NS}/image" Target="media/pixel.png"/>`);
    parts['word/media/pixel.png'] = TINY_PNG;
  }

  parts['[Content_Types].xml'] = strToU8(
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides.join('')}</Types>`,
  );
  parts['_rels/.rels'] = strToU8(
    `${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
  );
  parts['word/_rels/document.xml.rels'] = strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}">${rels.join('')}</Relationships>`);
  parts['word/document.xml'] = strToU8(`${XML_HEAD}<w:document ${NS_W} xmlns:m="${M_NS}"><w:body>${p.body}${p.sectPrFinal}</w:body></w:document>`);
  parts['word/styles.xml'] = strToU8(p.styles);
  parts['word/theme/theme1.xml'] = strToU8(themeXml());
  parts['docProps/core.xml'] = strToU8(
    `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEscape(p.title)}</dc:title><dc:creator>ODV Torture Suite</dc:creator></cp:coreProperties>`,
  );
  return zipSync(parts, { level: 6 });
}

// ── tiny XML helpers ──
const t = (text: string): string => `<w:t xml:space="preserve">${xmlEscape(text)}</w:t>`;
const run = (text: string, rPr = ''): string => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}${t(text)}</w:r>`;
const para = (inner: string, pPr = ''): string => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`;
const P = (text: string, pPr = '', rPr = ''): string => para(run(text, rPr), pPr);
const cell = (inner: string, tcPr = ''): string => `<w:tc>${tcPr ? `<w:tcPr>${tcPr}</w:tcPr>` : ''}${inner}</w:tc>`;
const row = (cells: string, trPr = ''): string => `<w:tr>${trPr ? `<w:trPr>${trPr}</w:trPr>` : ''}${cells}</w:tr>`;
const grid = (...w: number[]): string => `<w:tblGrid>${w.map((x) => `<w:gridCol w:w="${x}"/>`).join('')}</w:tblGrid>`;
const fld = (instr: string, cached: string): string =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(cached)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
const link = (rid: string, text: string): string =>
  `<w:hyperlink r:id="${rid}"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr>${t(text)}</w:r></w:hyperlink>`;

const BASE_STYLES_HEAD = `${XML_HEAD}<w:styles ${NS_W}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1" w:themeColor="hyperlink"/><w:u w:val="single"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="2F5496" w:themeColor="accent1" w:themeShade="BF"/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:qFormat/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`;

const stylesWith = (extra = ''): string => `${BASE_STYLES_HEAD}${extra}</w:styles>`;

const SECT_PORTRAIT = (extra = ''): string =>
  `<w:sectPr>${extra}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;

// ───────────────────────────── 1. nested tables ─────────────────────────────

function nestedTablesBody(): string {
  const inner = `<w:tbl><w:tblPr><w:tblW w:w="3600" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:color="888888"/><w:bottom w:val="single" w:sz="4" w:color="888888"/><w:insideH w:val="dotted" w:sz="4" w:color="888888"/></w:tblBorders></w:tblPr>${grid(1800, 1800)}
${row(cell(P('Inner A1'), '<w:tcW w:w="1800" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="DDEBF7"/>') + cell(P('Inner B1'), '<w:tcW w:w="1800" w:type="dxa"/>'))}
${row(cell(P('Inner A2 (spans)'), '<w:tcW w:w="3600" w:type="dxa"/><w:gridSpan w:val="2"/>'))}</w:tbl>`;

  const outer = `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="12" w:color="FF0000"/><w:left w:val="single" w:sz="12" w:color="FF0000"/><w:bottom w:val="single" w:sz="12" w:color="FF0000"/><w:right w:val="single" w:sz="12" w:color="FF0000"/><w:insideH w:val="single" w:sz="4" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:color="000000"/></w:tblBorders></w:tblPr>${grid(2000, 3000, 2000, 2000)}
${row(
  cell(P('Name', '', '<w:b/>'), '<w:tcW w:w="2000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="1F3864"/>') +
    cell(P('Details (spans 2)', '', '<w:b/><w:color w:val="FFFFFF"/>'), '<w:tcW w:w="5000" w:type="dxa"/><w:gridSpan w:val="2"/><w:shd w:val="clear" w:color="auto" w:fill="1F3864"/>') +
    cell(P('Status', '', '<w:b/>'), '<w:tcW w:w="2000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="1F3864"/>'),
  '<w:cantSplit/><w:tblHeader/>',
)}
${row(
  cell(P('Row-span start'), '<w:tcW w:w="2000" w:type="dxa"/><w:vMerge w:val="restart"/><w:shd w:val="clear" w:color="auto" w:fill="FFF2CC"/>') +
    cell(inner + P('After nested table.'), '<w:tcW w:w="3000" w:type="dxa"/><w:tcBorders><w:top w:val="double" w:sz="8" w:color="00AA00"/><w:left w:val="nil"/></w:tcBorders>') +
    cell(P('Wide'), '<w:tcW w:w="4000" w:type="dxa"/><w:gridSpan w:val="2"/>'),
  '<w:cantSplit/>',
)}
${row(
  cell(P(''), '<w:tcW w:w="2000" w:type="dxa"/><w:vMerge/>') +
    cell(P('Continues'), '<w:tcW w:w="3000" w:type="dxa"/>') +
    cell(P('Narrow'), '<w:tcW w:w="2000" w:type="dxa"/>') +
    cell(P('Done'), '<w:tcW w:w="2000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="C6EFCE"/>'),
)}
</w:tbl>`;

  return P('Nested & Merged Tables', '<w:pStyle w:val="Heading1"/>') + outer + P('Paragraph after the outer table.');
}

// ───────────────────────────── 2. deep style cascade ─────────────────────────────

function deepCascadeParts(): { styles: string; body: string } {
  const chain = ['Level1', 'Level2', 'Level3', 'Level4', 'Level5']
    .map((id, i) => {
      const basedOn = i === 0 ? 'Normal' : `Level${i}`;
      const rpr = [
        '<w:rPr>',
        i === 0 ? '<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:color w:val="C00000"/>' : '',
        i === 1 ? '<w:sz w:val="28"/>' : '',
        i === 2 ? '<w:i/>' : '',
        i === 3 ? '<w:b/>' : '', // bold toggle ON at level 4
        i === 4 ? '<w:color w:val="00B050"/>' : '',
        '</w:rPr>',
      ].join('');
      const ppr = i === 2 ? '<w:pPr><w:ind w:left="720"/><w:jc w:val="both"/></w:pPr>' : '';
      return `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/>${ppr}${rpr}</w:style>`;
    })
    .join('');
  const styles = stylesWith(
    `${chain}
<w:style w:type="paragraph" w:styleId="BoldHeading"><w:name w:val="BoldHeading"/><w:basedOn w:val="Normal"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="character" w:styleId="ToggleBold"><w:name w:val="ToggleBold"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="character" w:styleId="ThemeTint"><w:name w:val="ThemeTint"/><w:rPr><w:color w:val="4472C4" w:themeColor="accent1" w:themeTint="66"/></w:rPr></w:style>`,
  );
  const body = [
    P('Deep Style Cascade', '<w:pStyle w:val="Heading1"/>'),
    P('Level5 paragraph (5-deep basedOn chain: Normal→L1→L2→L3→L4→L5): Georgia, 14pt, italic, bold, green.', '<w:pStyle w:val="Level5"/>'),
    para(run('Bold heading + Strong char style → toggle XOR → NOT bold. ', '<w:rStyle w:val="Strong"/>'), '<w:pStyle w:val="BoldHeading"/>'),
    para(run('Bold heading + Strong + direct <w:b w:val="1"/> → forced bold ON.', '<w:rStyle w:val="Strong"/><w:b w:val="1"/>'), '<w:pStyle w:val="BoldHeading"/>'),
    para(run('Direct <w:b w:val="0"/> over bold heading → OFF.', '<w:b w:val="0"/>'), '<w:pStyle w:val="BoldHeading"/>'),
    para(
      run('accent1 ', '<w:color w:val="4472C4" w:themeColor="accent1"/>') +
        run('tint 40% ', '<w:color w:val="4472C4" w:themeColor="accent1" w:themeTint="66"/>') +
        run('shade 50% ', '<w:color w:val="4472C4" w:themeColor="accent1" w:themeShade="80"/>') +
        run('char-style tint ', '<w:rStyle w:val="ThemeTint"/>') +
        run('auto color', '<w:color w:val="auto"/>'),
    ),
    para(
      run('highlight yellow ', '<w:highlight w:val="yellow"/>') +
        run('shd pink ', '<w:shd w:val="clear" w:color="auto" w:fill="FFC0CB"/>') +
        run('both (highlight wins) ', '<w:highlight w:val="cyan"/><w:shd w:val="clear" w:color="auto" w:fill="FFC0CB"/>'),
    ),
    para(
      run('Boxed run one', '<w:bdr w:val="single" w:sz="8" w:space="1" w:color="FF0000"/>') +
        run(' boxed run two', '<w:bdr w:val="single" w:sz="8" w:space="1" w:color="FF0000"/>') +
        run(' unboxed ') +
        run('different box', '<w:bdr w:val="double" w:sz="6" w:space="2" w:color="0000FF"/>'),
    ),
    P('Paragraph with border + shading + custom indents.', '<w:pBdr><w:top w:val="single" w:sz="6" w:space="4" w:color="auto"/><w:bottom w:val="single" w:sz="6" w:space="4" w:color="auto"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:ind w:left="360" w:right="360"/>'),
  ].join('');
  return { styles, body };
}

// ───────────────────────────── 3. lists & typography ─────────────────────────────

function listsParts(): { numbering: string; body: string } {
  const lvl = (i: number, fmt: string, text: string, left: number, hanging: number): string =>
    `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${left}" w:hanging="${hanging}"/></w:pPr></w:lvl>`;
  const numbering = `${XML_HEAD}<w:numbering ${NS_W}>
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>
${lvl(0, 'decimal', '%1.', 720, 360)}${lvl(1, 'lowerLetter', '%2.', 1440, 360)}${lvl(2, 'lowerRoman', '%3.', 2160, 360)}${lvl(3, 'bullet', '•', 2880, 360)}</w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${lvl(0, 'bullet', '•', 720, 360)}</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>
<w:num w:numId="3"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;
  const li = (text: string, lv: number, num = 1): string =>
    P(text, `<w:numPr><w:ilvl w:val="${lv}"/><w:numId w:val="${num}"/></w:numPr>`);
  const miniTable = `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${grid(2500, 2500)}${row(cell(P('Interrupt'), '<w:tcW w:w="2500" w:type="dxa"/>') + cell(P('Table'), '<w:tcW w:w="2500" w:type="dxa"/>'))}</w:tbl>`;
  const body = [
    P('Lists & Typography', '<w:pStyle w:val="Heading1"/>'),
    li('Top-level decimal item', 0),
    li('Second-level lower letter', 1),
    li('Third-level lower roman', 2),
    li('Fourth-level bullet', 3),
    li('Back to level 3', 2),
    li('Back to level 2', 1),
    li('Top-level item two', 0),
    miniTable,
    li('Continues numbering after table (should be 3.)', 0),
    li('Restarted via new num (starts at 1.)', 0, 2),
    li('Bullet list, single level', 0, 3),
    li('Another bullet', 0, 3),
    P('Hanging indent paragraph: the first line starts at the left margin and subsequent lines are indented by half an inch, which only shows when this text wraps across multiple lines of the page.', '<w:ind w:left="720" w:hanging="720"/>'),
    P('First-line indent paragraph: the first line is indented by half an inch while the remainder wraps flush left, which again only shows with enough text to wrap.', '<w:ind w:firstLine="720"/>'),
    para(
      run('H') + run('2', '<w:vertAlign w:val="subscript"/>') + run('O and E=mc') + run('2', '<w:vertAlign w:val="superscript"/>') + run(' ') +
        run('double strike', '<w:dstrike/>') + run(' ') + run('single strike', '<w:strike/>') + run(' ') +
        run('wave underline', '<w:u w:val="wave" w:color="FF0000"/>') + run(' ') + run('dotted', '<w:u w:val="dotted"/>') + run(' ') +
        run('Small Caps Text', '<w:smallCaps/>') + run(' ') + run('ALL CAPS', '<w:caps/>') + run(' ') +
        run('spaced', '<w:spacing w:val="40"/>'),
    ),
  ].join('');
  return { numbering, body };
}

// ───────────────────────────── 4. RTL & multilingual ─────────────────────────────

function rtlBody(rid: string): string {
  const rtlP = (inner: string): string => para(inner, '<w:bidi/><w:jc w:val="left"/>');
  const rtlRun = (text: string): string => run(text, '<w:rtl/><w:rFonts w:cs="Arial"/><w:lang w:bidi="ar-SA"/>');
  return [
    P('RTL & Multilingual', '<w:pStyle w:val="Heading1"/>'),
    rtlP(rtlRun('مرحبا بالعالم') + run(' Hello World ') + rtlRun('هذا اختبار') + link(rid, ' example link ')),
    rtlP(run('שלום עולם', '<w:rtl/>') + run(' mixed English LTR run ') + run('עוד טקסט', '<w:rtl/>') + run(' 12345')),
    P('Greek: Ελληνικά — Καλημέρα κόσμε'),
    P('Cyrillic: Привет, мир — Русский текст'),
    P('Japanese: 日本語テスト — こんにちは世界'),
    P('Emoji: 📄✨ document sparkle 🚀'),
    P('Latin accents: café naïve Zürich Þórr'),
    para(run('Inline mix: ') + rtlRun('عربي') + run(' + ') + run('日本語', '<w:rFonts w:eastAsia="MS Mincho" w:hint="eastAsia"/>') + run(' + Ελλάδα + Россия')),
  ].join('');
}

// ───────────────────────────── 5. multi-section pagination ─────────────────────────────

function paginationParts(): { body: string; footnotes: string; headers: Record<string, string>; footers: Record<string, string>; finalSect: string } {
  const fnRef = (id: number): string => `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
  const longPara = (n: number): string =>
    P(`Paragraph ${n}: ` + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. '.repeat(3));
  const keepChain = Array.from({ length: 8 }, (_, i) => P(`Keep-with-next chain line ${i + 1}`, '<w:keepNext/><w:keepLines/>')).join('') + P('End of keep chain.');
  const bigRows = Array.from({ length: 25 }, (_, i) =>
    row(cell(P(`Row ${i + 1}`), '<w:tcW w:w="3000" w:type="dxa"/>') + cell(P(`Value ${(i + 1) * 7}`), '<w:tcW w:w="3000" w:type="dxa"/>'), '<w:cantSplit/>'),
  ).join('');
  const bigTable = `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${grid(3000, 3000)}${row(cell(P('Col A', '', '<w:b/>'), '<w:tcW w:w="3000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>') + cell(P('Col B', '', '<w:b/>'), '<w:tcW w:w="3000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>'), '<w:tblHeader/>')}${bigRows}</w:tbl>`;
  const hf = (label: string): string => para(run(`${label} — page `) + fld('PAGE', '1') + run(' of ') + fld('NUMPAGES', '4'));
  const section1End = `<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdHdefault"/><w:headerReference w:type="first" r:id="rIdHfirst"/><w:footerReference w:type="default" r:id="rIdFdefault"/><w:footerReference w:type="first" r:id="rIdFfirst"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr></w:pPr></w:p>`;
  const body = [
    P('Multi-section Pagination', '<w:pStyle w:val="Heading1"/>'),
    para(run('Portrait section with a footnote') + fnRef(2) + run(' and cross-page content.')),
    longPara(1), longPara(2), longPara(3),
    keepChain,
    bigTable,
    para(run('Second footnote lives near the end of section one') + fnRef(3) + run('.')),
    section1End,
    P('Landscape Section', '<w:pStyle w:val="Heading1"/>'),
    para(run('Landscape content with a third footnote') + fnRef(4) + run('.')),
    longPara(4),
  ].join('');
  const footnotes = `${XML_HEAD}<w:footnotes ${NS_W}><w:footnote w:type="separator" w:id="0"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="1"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>
${[2, 3, 4].map((id) => `<w:footnote w:id="${id}">${P(`Footnote ${id - 1}: explanatory text for the multi-page torture test.`)}</w:footnote>`).join('')}</w:footnotes>`;
  return {
    body,
    footnotes,
    headers: { default: hf('Header'), first: para(run('FIRST-PAGE HEADER (titlePg)', '<w:b/>')) },
    footers: { default: hf('Footer'), first: para(run('FIRST-PAGE FOOTER (titlePg)', '<w:i/>')) },
    finalSect: `<w:sectPr><w:headerReference w:type="default" r:id="rIdHdefault"/><w:footerReference w:type="default" r:id="rIdFdefault"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`,
  };
}

// ───────────────────────────── builders ─────────────────────────────

export function buildNestedTablesDocx(): Uint8Array {
  return assembleDocx({ title: 'Torture: nested tables', body: nestedTablesBody(), sectPrFinal: SECT_PORTRAIT(), styles: stylesWith() });
}

export function buildDeepCascadeDocx(): Uint8Array {
  const { styles, body } = deepCascadeParts();
  return assembleDocx({ title: 'Torture: deep cascade', body, sectPrFinal: SECT_PORTRAIT(), styles });
}

export function buildListsDocx(): Uint8Array {
  const { numbering, body } = listsParts();
  return assembleDocx({ title: 'Torture: lists & typography', body, numbering, sectPrFinal: SECT_PORTRAIT(), styles: stylesWith() });
}

export function buildRtlDocx(): Uint8Array {
  return assembleDocx({
    title: 'Torture: RTL & multilingual',
    body: rtlBody('rIdLink'),
    sectPrFinal: SECT_PORTRAIT(),
    styles: stylesWith(),
    hyperlinks: { rIdLink: 'https://example.com/rtl' },
  });
}

export function buildPaginationDocx(): Uint8Array {
  const p = paginationParts();
  return assembleDocx({
    title: 'Torture: multi-section pagination',
    body: p.body,
    sectPrFinal: p.finalSect,
    styles: stylesWith(),
    footnotes: p.footnotes,
    headers: p.headers,
    footers: p.footers,
  });
}

// ───────────────────────────── 6. math, redlines, tab leaders & centered table ─────────────────────────────

/** Native OMML quadratic formula: x = (-b ± √(b² - 4ac)) / 2a */
function quadraticOmml(): string {
  const mr = (text: string): string => `<m:r><m:t xml:space="preserve">${xmlEscape(text)}</m:t></m:r>`;
  const sup = (base: string, exp: string): string =>
    `<m:sSup><m:e>${mr(base)}</m:e><m:sup>${mr(exp)}</m:sup></m:sSup>`;
  const radicand = `${sup('b', '2')}${mr('−4ac')}`;
  const rad = `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${radicand}</m:e></m:rad>`;
  const numerator = `<m:d><m:dPr><m:begChr m:val="("/><m:endChr m:val=")"/></m:dPr><m:e>${mr('−b ± ')}${rad}</m:e></m:d>`;
  const fraction = `<m:f><m:num>${numerator}</m:num><m:den>${mr('2a')}</m:den></m:f>`;
  return `<m:oMathPara><m:oMath>${mr('x = ')}${fraction}</m:oMath></m:oMathPara>`;
}

/** Math, tracked changes, dot-leader TOC line and an 80% centered table. */
function mathRedlinesBody(): string {
  const redline = para(
    run('Status: ') +
      `<w:del w:id="1" w:author="Reviewer"><w:r><w:delText xml:space="preserve">Draft</w:delText></w:r></w:del>` +
      `<w:ins w:id="2" w:author="Editor"><w:r><w:t xml:space="preserve">Approved</w:t></w:r></w:ins>`,
  );
  const toc = para(
    run('Section 1 — Overview') + `<w:r><w:tab/></w:r>` + run('1'),
    '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9360"/></w:tabs>',
  );
  const centeredTable =
    `<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="pct"/><w:jc w:val="center"/>` +
    `<w:tblBorders><w:top w:val="single" w:sz="4" w:color="888888"/><w:bottom w:val="single" w:sz="4" w:color="888888"/><w:insideH w:val="single" w:sz="4" w:color="888888"/></w:tblBorders></w:tblPr>` +
    `${grid(4320, 4320)}` +
    row(cell(P('Metric'), '<w:tcW w:w="4320" w:type="dxa"/>') + cell(P('Value'), '<w:tcW w:w="4320" w:type="dxa"/>')) +
    row(cell(P('Centered at 80% width'), '<w:tcW w:w="4320" w:type="dxa"/>') + cell(P('Yes'), '<w:tcW w:w="4320" w:type="dxa"/>')) +
    `</w:tbl>`;
  return [
    P('Math, Redlines & Tab Leaders', '<w:pStyle w:val="Heading2"/>'),
    para(quadraticOmml()),
    redline,
    toc,
    centeredTable,
  ].join('');
}

/** One cohesive document combining all five complicated situations (with an image + link thrown in). */
export function buildComplexDocx(): Uint8Array {
  const cascade = deepCascadeParts();
  const lists = listsParts();
  const pag = paginationParts();
  const styles = stylesWith(cascade.styles.slice(cascade.styles.indexOf('<w:style w:type="paragraph" w:styleId="Level1"'), cascade.styles.lastIndexOf('</w:styles>')));
  const image = `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="457200"/><wp:docPr id="1" name="Pixel" descr="Stretched red pixel"/><a:graphic xmlns:a="${A_NS}"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="pixel.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  // Section 1 (portrait, titlePg) carries tables, cascade, lists, RTL; section 2 is landscape.
  const sec1Body = [
    P('Torture Complex: Everything At Once', '<w:pStyle w:val="Heading1"/>'),
    P('One document combining nested tables, a deep style cascade, mixed lists, RTL/multilingual text and multi-section pagination.'),
    image,
    nestedTablesBody(),
    cascade.body,
    lists.body,
    rtlBody('rIdLink'),
    mathRedlinesBody(),
  ].join('');
  const pagBody = pag.body.replace(/^<w:p>.*?<\/w:p>/, ''); // drop its own title (we have our own)
  const numberingFixed = lists.numbering;
  // Pagination body already ends section 1 with a titlePg break; fold the rest in after sec1Body.
  return assembleDocx({
    title: 'Torture Complex',
    body: sec1Body + P('Pagination & Sections', '<w:pStyle w:val="Heading1"/>') + pagBody,
    sectPrFinal: pag.finalSect,
    styles,
    numbering: numberingFixed,
    footnotes: pag.footnotes,
    headers: pag.headers,
    footers: pag.footers,
    media: true,
    hyperlinks: { rIdLink: 'https://example.com/rtl' },
  });
}

// ───────────────────────────── PPTX sample deck ─────────────────────────────

function pptxTheme(): string {
  return `${XML_HEAD}<a:theme xmlns:a="${A_NS}" name="ODV Sample"><a:themeElements>
<a:clrScheme name="ODV"><a:dk1><a:srgbClr val="1B2A41"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="324A5F"/></a:dk2><a:lt2><a:srgbClr val="F4F6F8"/></a:lt2>
<a:accent1><a:srgbClr val="0C7C59"/></a:accent1><a:accent2><a:srgbClr val="F18F01"/></a:accent2><a:accent3><a:srgbClr val="2E86AB"/></a:accent3><a:accent4><a:srgbClr val="A23B72"/></a:accent4><a:accent5><a:srgbClr val="6C757D"/></a:accent5><a:accent6><a:srgbClr val="C73E1D"/></a:accent6><a:hlink><a:srgbClr val="2E86AB"/></a:hlink><a:folHlink><a:srgbClr val="A23B72"/></a:folHlink></a:clrScheme>
<a:fontScheme name="ODV"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="ODV"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

const emu = (pt: number): number => Math.round(pt * 12700);
const xfrm = (x: number, y: number, w: number, h: number): string => `<a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>`;
const fill = (hex: string): string => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;

function sp(id: number, name: string, ph: string | undefined, box: string, geom: string, body: string, spExtra = ''): string {
  const nv = ph !== undefined ? `<p:nvPr><p:ph ${ph}/></p:nvPr>` : '<p:nvPr/>';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr${ph !== undefined ? '><a:spLocks noGrp="1"/></p:cNvSpPr' : '/'}>${nv}</p:nvSpPr><p:spPr>${box}${geom}${spExtra}</p:spPr>${body}</p:sp>`;
}
const tx = (paras: string, anchor = 't'): string => `<p:txBody><a:bodyPr wrap="square" anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody>`;
const rect = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
const SP_TREE_HEAD = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const sld = (bg: string, shapes: string): string =>
  `${XML_HEAD}<p:sld xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}"><p:cSld>${bg}<p:spTree>${SP_TREE_HEAD}${shapes}</p:spTree></p:cSld></p:sld>`;

function sampleDeckSlides(): [string, string, string] {
  const W = 960;
  const s1 = sld(
    `<p:bg><p:bgPr>${fill('1B2A41')}<a:effectLst/></p:bgPr></p:bg>`,
    sp(2, 'Accent bar', undefined, xfrm(0, 0, 18, 540), rect, '', `<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln>`) +
      sp(3, 'Title', 'type="ctrTitle"', xfrm(80, 170, 800, 120), rect, tx(`<a:p><a:pPr algn="l"/><a:r><a:rPr lang="en-US" sz="5400" b="1">${fill('FFFFFF')}</a:rPr><a:t>Office Document Viewer</a:t></a:r></a:p>`, 'b')) +
      sp(4, 'Subtitle', 'type="subTitle" idx="1"', xfrm(80, 300, 800, 80), rect, tx(`<a:p><a:pPr algn="l"/><a:r><a:rPr lang="en-US" sz="2400">${fill('9FB3C8')}</a:rPr><a:t>Faithful, selectable rendering of Word, OpenDocument and PowerPoint files</a:t></a:r></a:p>`)) +
      sp(5, 'Version tag', undefined, xfrm(80, 410, 190, 36), '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>', tx(`<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1400" b="1">${fill('FFFFFF')}</a:rPr><a:t>v2 · open source</a:t></a:r></a:p>`, 'ctr'), '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln>'),
  );
  const bullets = [
    ['Core', 'Parses DOCX, ODT and PPTX into one IR'],
    ['Renderer', 'IR → semantic, selectable HTML'],
    ['Viewer', 'Embeddable, themeable, offline'],
  ]
    .map(([k, v]) => `<a:p><a:pPr marL="285750" indent="-285750"><a:buClr><a:srgbClr val="0C7C59"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="2200" b="1">${fill('1B2A41')}</a:rPr><a:t>${xmlEscape(k as string)}: </a:t></a:r><a:r><a:rPr lang="en-US" sz="2200">${fill('324A5F')}</a:rPr><a:t>${xmlEscape(v as string)}</a:t></a:r></a:p>`)
    .join('');
  const s2 = sld(
    `<p:bg><p:bgPr>${fill('F4F6F8')}<a:effectLst/></p:bgPr></p:bg>`,
    sp(2, 'Title', 'type="title"', xfrm(48, 28, W - 96, 70), rect, tx(`<a:p><a:r><a:rPr lang="en-US" sz="3600" b="1">${fill('1B2A41')}</a:rPr><a:t>Architecture</a:t></a:r></a:p>`, 'ctr')) +
      sp(3, 'Bullets', 'idx="1"', xfrm(48, 120, 520, 260), rect, tx(bullets)) +
      sp(4, 'Core box', undefined, xfrm(600, 130, 300, 70), '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>', tx(`<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1800" b="1">${fill('FFFFFF')}</a:rPr><a:t>core · parse</a:t></a:r></a:p>`, 'ctr'), '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln>') +
      sp(5, 'Renderer box', undefined, xfrm(600, 230, 300, 70), '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>', tx(`<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1800" b="1">${fill('FFFFFF')}</a:rPr><a:t>renderer · HTML</a:t></a:r></a:p>`, 'ctr'), '<a:solidFill><a:schemeClr val="accent3"/></a:solidFill><a:ln><a:noFill/></a:ln>') +
      sp(6, 'Viewer box', undefined, xfrm(600, 330, 300, 70), '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>', tx(`<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1800" b="1">${fill('FFFFFF')}</a:rPr><a:t>viewer · UI</a:t></a:r></a:p>`, 'ctr'), '<a:solidFill><a:schemeClr val="accent2"/></a:solidFill><a:ln><a:noFill/></a:ln>') +
      `<p:pic><p:nvPicPr><p:cNvPr id="7" name="Logo" descr="Product logo placeholder"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(48, 410, 64, 64)}${rect}</p:spPr></p:pic>` +
      sp(8, 'Caption', undefined, xfrm(124, 420, 600, 40), rect, tx(`<a:p><a:r><a:rPr lang="en-US" sz="1600" i="1">${fill('6C757D')}</a:rPr><a:t>Docs flow left to right: parse, render, view.</a:t></a:r></a:p>`, 'ctr')),
  );
  const cellXml = (text: string, fillHex: string, bold: boolean, color: string): string =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1800"${bold ? ' b="1"' : ''}>${fill(color)}</a:rPr><a:t>${xmlEscape(text)}</a:t></a:r></a:p></a:txBody><a:tcPr anchor="ctr">${fill(fillHex)}</a:tcPr></a:tc>`;
  const spanCell = `<a:tc gridSpan="3"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="2000" b="1">${fill('FFFFFF')}</a:rPr><a:t>Format Support Comparison</a:t></a:r></a:p></a:txBody><a:tcPr anchor="ctr">${fill('1B2A41')}</a:tcPr></a:tc><a:tc hMerge="1"><a:txBody><a:bodyPr/><a:p><a:endParaRPr lang="en-US"/></a:p></a:txBody><a:tcPr/></a:tc><a:tc hMerge="1"><a:txBody><a:bodyPr/><a:p><a:endParaRPr lang="en-US"/></a:p></a:txBody><a:tcPr/></a:tc>`;
  const dataRow = (a: string, b: string, c: string, zebra: boolean): string =>
    `<a:tr h="${emu(44)}">${cellXml(a, zebra ? 'E8F1EE' : 'FFFFFF', true, '1B2A41')}${cellXml(b, zebra ? 'E8F1EE' : 'FFFFFF', false, '324A5F')}${cellXml(c, zebra ? 'E8F1EE' : 'FFFFFF', false, '324A5F')}</a:tr>`;
  const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Comparison"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(48)}" y="${emu(130)}"/><a:ext cx="${emu(864)}" cy="${emu(220)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid><a:gridCol w="${emu(288)}"/><a:gridCol w="${emu(288)}"/><a:gridCol w="${emu(288)}"/></a:tblGrid>
<a:tr h="${emu(44)}">${spanCell}</a:tr>
<a:tr h="${emu(44)}">${cellXml('Format', 'D9E2EC', true, '1B2A41')}${cellXml('Text & styles', 'D9E2EC', true, '1B2A41')}${cellXml('Tables & images', 'D9E2EC', true, '1B2A41')}</a:tr>
${dataRow('DOCX', 'Full cascade', 'Merged cells, inline', false)}${dataRow('ODT', 'Automatic styles', 'Tables, frames', true)}${dataRow('PPTX', 'Runs & bullets', 'Shapes, tables, pics', false)}
</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const s3 = sld(
    `<p:bg><p:bgPr>${fill('FFFFFF')}<a:effectLst/></p:bgPr></p:bg>`,
    sp(2, 'Title', 'type="title"', xfrm(48, 28, W - 96, 70), rect, tx(`<a:p><a:r><a:rPr lang="en-US" sz="3600" b="1">${fill('1B2A41')}</a:rPr><a:t>Comparison</a:t></a:r></a:p>`, 'ctr')) + table +
      sp(4, 'Footer note', undefined, xfrm(48, 400, 864, 40), rect, tx(`<a:p><a:r><a:rPr lang="en-US" sz="1400">${fill('6C757D')}</a:rPr><a:t>Speaker notes accompany this slide.</a:t></a:r></a:p>`, 'ctr')),
  );
  return [s1, s2, s3];
}

const LAYOUT_REL = `<Relationship Id="rIdL" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`;

function slideMasterXml(): string {
  return `${XML_HEAD}<p:sldMaster xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}"><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${SP_TREE_HEAD}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`;
}

export function buildSamplePptx(): Uint8Array {
  const [s1, s2, s3] = sampleDeckSlides();
  const notes = `${XML_HEAD}<p:notes xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}"><p:cSld><p:spTree>${SP_TREE_HEAD}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Walk through the table row by row: DOCX has the richest cascade, ODT relies on automatic styles, PPTX is shape-first.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
  const slideCT = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
${[1, 2, 3].map((n) => `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="${slideCT}"/>`).join('')}
<Override PartName="/ppt/notesSlides/notesSlide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="${PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ),
    'docProps/core.xml': strToU8(
      `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>ODV Sample Deck</dc:title><dc:creator>ODV Torture Suite</dc:creator></cp:coreProperties>`,
    ),
    'ppt/presentation.xml': strToU8(
      `${XML_HEAD}<p:presentation xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rIdNM"/></p:notesMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/><p:sldId id="258" r:id="rId4"/></p:sldIdLst><p:sldSz cx="${emu(960)}" cy="${emu(540)}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/theme" Target="theme/theme1.xml"/><Relationship Id="rIdM" Type="${REL_NS}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rIdNM" Type="${REL_NS}/notesMaster" Target="notesMasters/notesMaster1.xml"/>${[1, 2, 3].map((n) => `<Relationship Id="rId${n + 1}" Type="${REL_NS}/slide" Target="slides/slide${n}.xml"/>`).join('')}</Relationships>`,
    ),
    'ppt/theme/theme1.xml': strToU8(pptxTheme()),
    'ppt/slides/slide1.xml': strToU8(s1),
    'ppt/slides/slide2.xml': strToU8(s2),
    'ppt/slides/slide3.xml': strToU8(s3),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}">${LAYOUT_REL}</Relationships>`),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}">${LAYOUT_REL}<Relationship Id="rIdImg" Type="${REL_NS}/image" Target="../media/logo.png"/></Relationships>`),
    'ppt/slides/_rels/slide3.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}">${LAYOUT_REL}<Relationship Id="rIdN" Type="${REL_NS}/notesSlide" Target="../notesSlides/notesSlide3.xml"/></Relationships>`),
    'ppt/notesSlides/notesSlide3.xml': strToU8(notes),
    'ppt/notesSlides/_rels/notesSlide3.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/notesMaster" Target="../notesMasters/notesMaster1.xml"/><Relationship Id="rId2" Type="${REL_NS}/slide" Target="../slides/slide3.xml"/></Relationships>`),
    'ppt/slideMasters/slideMaster1.xml': strToU8(slideMasterXml()),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL_NS}/theme" Target="../theme/theme1.xml"/></Relationships>`),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(
      `${XML_HEAD}<p:sldLayout xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${SP_TREE_HEAD}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    ),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`),
    'ppt/notesMasters/notesMaster1.xml': strToU8(
      `${XML_HEAD}<p:notesMaster xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${REL_NS}"><p:cSld><p:spTree>${SP_TREE_HEAD}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:notesMaster>`,
    ),
    'ppt/notesMasters/_rels/notesMaster1.xml.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL_NS}/theme" Target="../theme/theme2.xml"/></Relationships>`),
    'ppt/theme/theme2.xml': strToU8(pptxTheme()),
    'ppt/media/logo.png': TINY_PNG,
  };
  return zipSync(parts, { level: 6 });
}

// ───────────────────────────── suite + persistence ─────────────────────────────

export function buildTortureSuite(): SyntheticFixture[] {
  return [
    { name: 'torture-nested-tables.docx', description: 'Nested tables, gridSpan+vMerge, tblHeader, cantSplit, conflicting borders', bytes: buildNestedTablesDocx() },
    { name: 'torture-deep-cascade.docx', description: '5-deep basedOn chain, bold toggle XOR, theme tint/shade, highlight vs shd, run borders', bytes: buildDeepCascadeDocx() },
    { name: 'torture-lists-and-typography.docx', description: '4-level mixed lists, interrupted/restarted numbering, hanging indents, exotic run effects', bytes: buildListsDocx() },
    { name: 'torture-rtl-multilingual.docx', description: 'Arabic/Hebrew RTL with embedded LTR, Greek, Cyrillic, CJK, emoji', bytes: buildRtlDocx() },
    { name: 'torture-multisection-pagination.docx', description: 'Portrait+landscape sections, titlePg, keepNext chain, 25-row header table, footnotes, PAGE/NUMPAGES', bytes: buildPaginationDocx() },
    { name: 'torture-complex.docx', description: 'All five torture situations plus OMML math, tracked changes, dot-leader TOC tab and a centered 80% table', bytes: buildComplexDocx() },
    { name: 'sample-deck.pptx', description: 'Realistic 3-slide deck: title, architecture, comparison table + notes', bytes: buildSamplePptx() },
  ];
}

/**
 * Writes the showcase files: `torture-complex.docx` and `sample-deck.pptx` into the validation
 * corpus and the viewer's public test documents. The component torture docs stay in-memory only
 * (they run through coverage as synthetic fixtures).
 */
export function writeShowcaseFiles(): string[] {
  const written: string[] = [];
  const targets = [join(packageRoot, 'corpus'), join(repoRoot, 'apps/viewer/public/test-documents')];
  const showcase = new Set(['torture-complex.docx', 'sample-deck.pptx']);
  for (const fx of buildTortureSuite()) {
    if (!showcase.has(fx.name)) continue;
    for (const dir of targets) {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, fx.name);
      writeFileSync(path, fx.bytes);
      written.push(path);
    }
  }
  return written;
}

if (process.argv[1]?.endsWith('tortureSuite.ts')) {
  for (const p of writeShowcaseFiles()) console.log(`wrote ${p}`);
}
