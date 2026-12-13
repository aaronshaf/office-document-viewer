/**
 * IEEE two-column academic paper showcase.
 *
 * Builds a publication-style `.docx`: a full-width title block (section 1, Letter portrait, 0.75in
 * margins) followed by a continuous two-column band (section 2, `w:cols num=2 space=360 sep=1`).
 * It exercises OMML, a native 3-series ChartML column chart, an IEEE three-line table with a
 * row-level `w:sdt`, a real footnote, a `REF` cross-reference and a `w:ptab` flush-right footer.
 *
 * Run directly to regenerate the fixture:
 *   bun tools/validation/src/synthetic/ieeePaper.ts
 * which writes both `tools/validation/corpus/academic/ieee-two-column-paper.docx` and
 * `apps/viewer/public/test-documents/ieee-two-column-paper.docx`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REL_BASE,
  WML_NS,
  buildOpcPackage,
  escapeXml,
  relationshipsXml,
  type PackagePart,
} from './opcPackage.js';

const MARGIN_TWIPS = 1080; // 0.75in
const PAGE_W = 12240; // Letter portrait, 8.5in
const PAGE_H = 15840; // 11in
const COLUMN_GAP = 360; // 0.25in

const TITLE = 'Client-Side Verification of Office Open XML Layout Fidelity';

// ---------------------------------------------------------------------------
// Styles (IEEE: Times 10pt body, small-caps centred section headings)
// ---------------------------------------------------------------------------

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${WML_NS}>
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="200"/></w:pPr><w:rPr><w:b/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Author"><w:name w:val="Author"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:after="120"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Abstract"><w:name w:val="Abstract"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:jc w:val="both"/><w:spacing w:after="120"/><w:ind w:left="360" w:right="360"/></w:pPr><w:rPr><w:i/><w:sz w:val="18"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="BodyText"><w:name w:val="Body Text"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:jc w:val="both"/><w:spacing w:after="60"/><w:ind w:firstLine="288"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="BodyText"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/><w:jc w:val="center"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:sz w:val="20"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="40" w:after="120"/></w:pPr><w:rPr><w:sz w:val="16"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:sz w:val="16"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:jc w:val="both"/></w:pPr><w:rPr><w:sz w:val="16"/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:tabs><w:tab w:val="right" w:pos="9720"/></w:tabs></w:pPr><w:rPr><w:i/><w:sz w:val="16"/></w:rPr></w:style>
</w:styles>`;

const SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:defaultTabStop w:val="720"/><w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr></w:settings>`;

// ---------------------------------------------------------------------------
// Inline helpers
// ---------------------------------------------------------------------------

type Piece = string | { readonly text: string; readonly italic?: boolean; readonly bold?: boolean };

function run(piece: Piece): string {
  if (typeof piece === 'string') return `<w:r><w:t xml:space="preserve">${escapeXml(piece)}</w:t></w:r>`;
  const rPr = `${piece.bold === true ? '<w:b/>' : ''}${piece.italic === true ? '<w:i/>' : ''}`;
  return `<w:r>${rPr !== '' ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${escapeXml(piece.text)}</w:t></w:r>`;
}

function para(style: string, pieces: readonly Piece[], extraPPr = ''): string {
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${extraPPr}</w:pPr>${pieces.map(run).join('')}</w:p>`;
}

/** A complex field (`fldChar` begin/instr/separate/result/end) with cached visible text. */
function field(instr: string, cached: string): string {
  return (
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
    `<w:r><w:instrText xml:space="preserve"> ${escapeXml(instr)} </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
    `<w:r><w:t xml:space="preserve">${escapeXml(cached)}</w:t></w:r>` +
    `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
  );
}

function footnoteRef(id: number): string {
  return `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
}

// ---------------------------------------------------------------------------
// OMML (token-recall formula)
// ---------------------------------------------------------------------------

const mr = (t: string): string => `<m:r><m:t xml:space="preserve">${escapeXml(t)}</m:t></m:r>`;
const msub = (base: string, sub: string): string =>
  `<m:sSub><m:e>${mr(base)}</m:e><m:sub>${mr(sub)}</m:sub></m:sSub>`;

function recallEquation(): string {
  const numerator = `${mr('|')}${msub('T', 'i')}${mr(' ∩ ')}${msub('G', 'i')}${mr('|')}`;
  const denominator = `${mr('|')}${msub('G', 'i')}${mr('|')}`;
  const sum =
    `<m:nary><m:naryPr><m:chr m:val="∑"/><m:limLoc m:val="undOvr"/></m:naryPr>` +
    `<m:sub>${mr('i=1')}</m:sub><m:sup>${mr('N')}</m:sup>` +
    `<m:e><m:f><m:num>${numerator}</m:num><m:den>${denominator}</m:den></m:f></m:e></m:nary>`;
  const outer = `<m:f><m:num>${mr('1')}</m:num><m:den>${mr('N')}</m:den></m:f>`;
  return `<w:p><w:pPr><w:pStyle w:val="BodyText"/><w:ind w:firstLine="0"/><w:jc w:val="center"/></w:pPr>` +
    `<m:oMathPara><m:oMathParaPr><m:jc m:val="center"/></m:oMathParaPr><m:oMath>` +
    `${mr('Recall=')}${outer}${sum}` +
    `</m:oMath></m:oMathPara></w:p>`;
}

// ---------------------------------------------------------------------------
// ChartML: three series (test suites) across three systems
// ---------------------------------------------------------------------------

const SYSTEMS = ['Baseline', 'Pandoc', 'ODV (this work)'] as const;
const SUITES = ['Thesis', 'STEM Math', 'Multilingual'] as const;
/** Illustrative recall values (percent) used only to exercise layout; not measured results. */
const RECALL: Readonly<Record<(typeof SUITES)[number], readonly number[]>> = {
  Thesis: [71, 84, 96],
  'STEM Math': [58, 62, 93],
  Multilingual: [49, 55, 91],
};
const SERIES_COLORS = ['1F4E79', '2E75B6', 'A9C4E2'] as const;

function chartXml(): string {
  const categories = `<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$4</c:f><c:strCache><c:ptCount val="3"/>${SYSTEMS.map(
    (s, i) => `<c:pt idx="${i}"><c:v>${escapeXml(s)}</c:v></c:pt>`,
  ).join('')}</c:strCache></c:strRef></c:cat>`;
  const series = SUITES.map((suite, si) => {
    const col = String.fromCharCode('B'.charCodeAt(0) + si);
    const values = RECALL[suite];
    return (
      `<c:ser><c:idx val="${si}"/><c:order val="${si}"/>` +
      `<c:tx><c:strRef><c:f>Sheet1!$${col}$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${escapeXml(suite)}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
      `<c:spPr><a:solidFill><a:srgbClr val="${SERIES_COLORS[si] ?? '000000'}"/></a:solidFill></c:spPr>` +
      `<c:invertIfNegative val="0"/>${categories}` +
      `<c:val><c:numRef><c:f>Sheet1!$${col}$2:$${col}$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/>${values
        .map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)
        .join('')}</c:numCache></c:numRef></c:val></c:ser>`
    );
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:roundedCorners val="0"/>
<c:chart>
<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="0"/></a:pPr><a:r><a:rPr lang="en-US" sz="900" b="0"/><a:t>Token recall by system and test suite (%)</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>
<c:autoTitleDeleted val="0"/>
<c:plotArea><c:layout/>
<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}
<c:gapWidth val="80"/><c:axId val="5001"/><c:axId val="5002"/></c:barChart>
<c:catAx><c:axId val="5001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="5002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>
<c:valAx><c:axId val="5002"/><c:scaling><c:orientation val="minMax"/><c:max val="100"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="5001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>
</c:plotArea>
<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>
<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>
</c:chart></c:chartSpace>`;
}

function chartDrawing(): string {
  // 3.2in wide x 2.2in tall, fits the 3.375in column.
  return (
    `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2926080" cy="2011680"/>` +
    `<wp:docPr id="1" name="Recall chart" descr="Column chart of token recall for Baseline, Pandoc and ODV across Thesis, STEM Math and Multilingual suites"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart1"/></a:graphicData></a:graphic>` +
    `</wp:inline></w:drawing></w:r>`
  );
}

// ---------------------------------------------------------------------------
// IEEE three-line results table (top rule, header rule, bottom rule)
// ---------------------------------------------------------------------------

const TABLE_COLS = [1440, 720, 720, 720, 720] as const;
const RULE_HEAVY = '<w:top w:val="single" w:sz="8" w:space="0" w:color="000000"/>';

function tableCell(text: string, width: number, borders: string, bold = false): string {
  const rPr = bold ? '<w:rPr><w:b/></w:rPr>' : '';
  return (
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/><w:tcBorders>${borders}</w:tcBorders><w:vAlign w:val="center"/></w:tcPr>` +
    `<w:p><w:pPr><w:pStyle w:val="TableText"/></w:pPr><w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p></w:tc>`
  );
}

function resultsTable(): string {
  const mean = (values: readonly number[]): string => (values.reduce((a, b) => a + b, 0) / values.length).toFixed(1);
  const headerCells = ['System', ...SUITES, 'Mean'];
  const headerBorders = `${RULE_HEAVY}<w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>`;
  const header = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${headerCells
    .map((c, i) => tableCell(c, TABLE_COLS[i] ?? 720, headerBorders, true))
    .join('')}</w:tr>`;
  const bodyRows = SYSTEMS.map((system, si) => {
    const values = SUITES.map((s) => RECALL[s][si] ?? 0);
    const last = si === SYSTEMS.length - 1;
    const borders = last ? '<w:bottom w:val="single" w:sz="8" w:space="0" w:color="000000"/>' : '';
    const cells = [system, ...values.map(String), mean(values)];
    return `<w:tr>${cells.map((c, i) => tableCell(c, TABLE_COLS[i] ?? 720, borders)).join('')}</w:tr>`;
  });
  // Row-level content control (CT_SdtRow) wrapping the final body row.
  const wrapped = bodyRows.slice(0, -1).join('') +
    `<w:sdt><w:sdtPr><w:alias w:val="Summary row"/><w:tag w:val="summary-row"/></w:sdtPr><w:sdtContent>${bodyRows.at(-1) ?? ''}</w:sdtContent></w:sdt>`;
  const total = TABLE_COLS.reduce((a, b) => a + b, 0);
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${total}" w:type="dxa"/><w:jc w:val="center"/>` +
    `<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>` +
    `<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="58" w:type="dxa"/><w:right w:w="58" w:type="dxa"/></w:tblCellMar><w:tblLook w:val="04A0"/></w:tblPr>` +
    `<w:tblGrid>${TABLE_COLS.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${header}${wrapped}</w:tbl>`
  );
}

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------

function sectPr(opts: { readonly columns: number; readonly footerRel: string }): string {
  const cols = opts.columns === 2
    ? `<w:cols w:num="2" w:space="${COLUMN_GAP}" w:sep="1"/>`
    : `<w:cols w:space="720"/>`;
  return (
    `<w:sectPr><w:footerReference w:type="default" r:id="${opts.footerRel}"/>` +
    `<w:type w:val="continuous"/>` +
    `<w:pgSz w:w="${PAGE_W}" w:h="${PAGE_H}"/>` +
    `<w:pgMar w:top="${MARGIN_TWIPS}" w:right="${MARGIN_TWIPS}" w:bottom="${MARGIN_TWIPS}" w:left="${MARGIN_TWIPS}" w:header="540" w:footer="540" w:gutter="0"/>` +
    `${cols}</w:sectPr>`
  );
}

function bodyXml(): string {
  const heading = (text: string, bookmark?: string): string => {
    if (bookmark === undefined) return para('Heading1', [text]);
    return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="0" w:name="${bookmark}"/>${run(text)}<w:bookmarkEnd w:id="0"/></w:p>`;
  };
  const body = (...pieces: readonly Piece[]): string => para('BodyText', pieces);

  // ---- Section 1: full-width title block (portrait Letter, 0.75in margins) ----
  const section1End =
    `<w:p><w:pPr><w:pStyle w:val="Abstract"/><w:spacing w:after="200"/>${sectPr({ columns: 1, footerRel: 'rIdFooter1' })}</w:pPr>` +
    `${run({ text: 'Index Terms', bold: true, italic: true })}${run({ text: '—Office Open XML, WordprocessingML, layout fidelity, client-side rendering, conformance testing.', italic: true })}</w:p>`;
  const section1 = [
    para('Title', [TITLE]),
    para('Author', ['First Author¹, Second Author²']),
    para('Author', [{ text: '¹Department of Computer Science, Example University, City, Country' }]),
    para('Author', [{ text: '²Research Group on Document Engineering, Example Institute, City, Country' }], '<w:spacing w:after="200"/>'),
    para('Abstract', [
      { text: 'Abstract—', bold: true },
      'We present a client-side verifier for Office Open XML layout fidelity. A document is parsed into a typed intermediate representation, checked against structural invariants, and rendered to HTML without a server round-trip. We evaluate token recall for three test suites and show that the verifier preserves equations, charts, footnotes, cross-references and multi-column flow in a single pass.',
    ]),
    section1End,
  ].join('');

  // ---- Section 2: two-column continuous band on page 1 ----
  const section2 = [
    heading('I. INTRODUCTION'),
    body(
      'Word-processing documents remain the lingua franca of academic exchange, yet their layout semantics are defined by a large, interacting subset of ECMA-376 [1]. Rendering them faithfully in a browser demands that section geometry, column flow, style cascade and embedded objects be honoured together rather than one at a time.',
    ),
    body(
      'This paper describes a verifier that runs entirely on the client. It reports integrity grades for each document and makes the structure of a file inspectable before any pixels are drawn.',
    ),
    heading('II. FORMAL VERIFICATION MODEL'),
    body(
      'Let T_i denote the set of tokens emitted by the verifier for page or block i and G_i the gold token sequence from the reference rendering. Token recall over N blocks is defined as Eq. (1).',
    ),
    recallEquation(),
    `<w:p><w:pPr><w:pStyle w:val="BodyText"/></w:pPr>${run(
      'A document is graded verified when no IR invariant is violated and every structural node carries the attributes required by its specification clause. Any violation downgrades the grade to degraded.',
    )}${footnoteRef(1)}</w:p>`,
    heading('III. EMPIRICAL EVALUATION', 'sec_eval'),
    body(
      'Fig. 1 compares token recall across three suites. The thesis suite contains long, sectioned manuscripts; the STEM suite is dominated by display mathematics; the multilingual suite mixes scripts with bidirectional runs.',
    ),
    `<w:p><w:pPr><w:pStyle w:val="TableText"/><w:keepNext/></w:pPr>${chartDrawing()}</w:p>`,
    para('Caption', [{ text: 'Fig. 1. ', bold: true }, 'Token recall (%) by system and test suite.']),
    body(
      'Table I summarises the same measurements with per-suite and mean values. The verifier is ahead on every suite; the gap widens on multilingual text, where bidirectional handling dominates the error budget.',
    ),
    `<w:p><w:pPr><w:pStyle w:val="Caption"/><w:keepNext/></w:pPr>${run({ text: 'TABLE I. ', bold: true })}${run('RECALL BY SYSTEM AND SUITE')}</w:p>`,
    resultsTable(),
    `<w:p><w:pPr><w:pStyle w:val="BodyText"/><w:spacing w:before="60"/><w:ind w:firstLine="0"/></w:pPr>${run('The cross-reference in Section ')}${field('REF sec_eval \\h', 'III. Empirical Evaluation')}${run(' records the evaluation protocol.')}</w:p>`,
    heading('IV. CONCLUSION'),
    body(
      'A browser-resident verifier can grade the layout fidelity of academic documents with no server round-trip. Future work will extend the oracle to Strict OOXML variants and to native SmartArt layout.',
    ),
    heading('REFERENCES'),
    `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${run('[1] ECMA-376, Office Open XML File Formats, Part 1: Fundamentals and Markup Language Reference.')}</w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${run('[2] ISO/IEC 29500-1:2016, Information technology — Office Open XML — Part 1.')}</w:p>`,
  ].join('');

  // Final section properties: the two-column continuous band that ends the document.
  const finalSectPr = sectPr({ columns: 2, footerRel: 'rIdFooter1' });
  return section1 + section2 + finalSectPr;
}

function footerXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr ${WML_NS}><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>` +
    `${run('Odv verification report — IEEE two-column showcase')}` +
    `<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/></w:r>` +
    `${run('Page ')}${field('PAGE', '1')}</w:p></w:ftr>`;
}

function footnotesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${WML_NS}>` +
    `<w:footnote w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:separator/></w:r></w:p></w:footnote>` +
    `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>` +
    `<w:footnote w:id="1"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>` +
    `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>` +
    `${run(' Figures in Table I and Fig. 1 are illustrative values chosen to exercise the layout engine; they are not measured results.')}</w:p></w:footnote>` +
    `</w:footnotes>`;
}

function documentXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS}><w:body>${bodyXml()}</w:body></w:document>`;
}

/** Builds the IEEE two-column academic paper as an in-memory `.docx`. */
export function buildIeeeTwoColumnPaper(): Uint8Array {
  const parts: Record<string, PackagePart> = {
    '_rels/.rels': relationshipsXml([
      ['rId1', `${REL_BASE}/officeDocument`, 'word/document.xml'],
      ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'],
    ]),
    'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escapeXml(TITLE)}</dc:title><dc:creator>First Author</dc:creator></cp:coreProperties>`,
    'word/document.xml': documentXml(),
    'word/_rels/document.xml.rels': relationshipsXml([
      ['rIdStyles', `${REL_BASE}/styles`, 'styles.xml'],
      ['rIdSettings', `${REL_BASE}/settings`, 'settings.xml'],
      ['rIdFooter1', `${REL_BASE}/footer`, 'footer1.xml'],
      ['rIdFootnotes', `${REL_BASE}/footnotes`, 'footnotes.xml'],
      ['rIdChart1', `${REL_BASE}/chart`, 'charts/chart1.xml'],
    ]),
    'word/styles.xml': STYLES_XML,
    'word/settings.xml': SETTINGS_XML,
    'word/footer1.xml': footerXml(),
    'word/footnotes.xml': footnotesXml(),
    'word/charts/chart1.xml': chartXml(),
  };
  return buildOpcPackage(parts);
}

// ---------------------------------------------------------------------------
// CLI: regenerate both fixture copies
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../../..');
const CORPUS_PATH = join(repoRoot, 'tools/validation/corpus/academic/ieee-two-column-paper.docx');
const VIEWER_PATH = join(repoRoot, 'apps/viewer/public/test-documents/ieee-two-column-paper.docx');

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && /ieeePaper\.ts$/.test(entry);
}

if (isEntryPoint()) {
  const bytes = buildIeeeTwoColumnPaper();
  for (const target of [CORPUS_PATH, VIEWER_PATH]) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    console.log(`wrote ${target} (${bytes.byteLength} bytes)`);
  }
}
