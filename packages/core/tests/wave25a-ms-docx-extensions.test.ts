import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocx } from '../src/formats/docx/index.js';
import type { ModernCommentEntry } from '../src/formats/docx/comments.js';
import {
  formatDecimalZeroPad,
  formatModularAlphabet,
  formatNumber,
  MODULAR_ALPHABET_SIZE,
  NumberingState,
  parseNumbering,
} from '../src/formats/docx/numbering.js';
import { parseSectPr } from '../src/formats/docx/sections.js';
import {
  applyW14TextEffectsToStyle,
  applyWordExtensionMarkup,
  computeMsoCrc32Base64,
  decodeSymExChar,
  isCanonicalStGuid,
  parseAnchorIdAndNoSpellErr,
  parseCommentEntityInfo,
  parseCommentsExtensibleRoot,
  parseDocxSettingsExtensions,
  parseLongHexNumber,
  parseNumberingDurableId,
  parseSdtExtensions,
  parseStGuid,
  parseW14DocId,
  parseW14TextEffects,
  parseW16ExtLst,
  resolveCalendarType,
  resolveRevisionDate,
  shouldApplyDefaultImageDpi,
  storeItemChecksumMatches,
  umAlQuraFallbackCalendar,
  unescapeRichTextDataBinding,
  validateCompoundLine,
  validateLineCap,
  validatePenAlignment,
  validateRectAlignment,
  W16_REACTIONS_URI,
  type DocxSettingsExtensions,
} from '../src/formats/docx/wordExtensions.js';
import type { FlowDocumentIR, ParagraphBlock, TextRunNode } from '../src/ir/types.js';
import { NS } from '../src/xml/namespaces.js';
import { parseXml } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
const W16 = 'http://schemas.microsoft.com/office/word/2018/wordml';
const W16SE = 'http://schemas.microsoft.com/office/word/2015/wordml/symex';
const W16CID = 'http://schemas.microsoft.com/office/word/2016/wordml/cid';
const W16CEX = 'http://schemas.microsoft.com/office/word/2018/wordml/cex';
const W16SDTDH = 'http://schemas.microsoft.com/office/word/2020/wordml/sdtdatahash';
const W16DU = 'http://schemas.microsoft.com/office/word/2023/wordml/word16du';
const W16SDTFL = 'http://schemas.microsoft.com/office/word/2024/wordml/sdtformatlock';
const W16CEI = 'http://schemas.microsoft.com/office/word/2026/wordml/cei';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const DS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const GUID = '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}';
const EMP_NS = 'http://example.com/emp';

const DOC_NS = [
  `xmlns:w="${W}"`,
  `xmlns:r="${R}"`,
  `xmlns:mc="${MC}"`,
  `xmlns:w14="${W14}"`,
  `xmlns:w15="${W15}"`,
  `xmlns:w16="${W16}"`,
  `xmlns:w16se="${W16SE}"`,
  `xmlns:w16cid="${W16CID}"`,
  `xmlns:w16cex="${W16CEX}"`,
  `xmlns:w16sdtdh="${W16SDTDH}"`,
  `xmlns:w16du="${W16DU}"`,
  `xmlns:w16sdtfl="${W16SDTFL}"`,
  `xmlns:w16cei="${W16CEI}"`,
  `mc:Ignorable="w14 w15 w16 w16se w16cid w16cex w16sdtdh w16du w16sdtfl w16cei"`,
].join(' ');

interface DocxParts {
  readonly body: string;
  readonly styles?: string;
  readonly settings?: string;
  readonly numbering?: string;
  readonly extra?: Record<string, string>;
  readonly extraRels?: string;
  readonly extraOverrides?: string;
  readonly documentAttrs?: string;
}

function makeDocx(parts: DocxParts): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${parts.numbering !== undefined ? `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` : ''}${parts.extraOverrides ?? ''}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(
      `${XML}<w:document ${DOC_NS} ${parts.documentAttrs ?? ''}><w:body>${parts.body}</w:body></w:document>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="${R}/settings" Target="settings.xml"/>${parts.numbering !== undefined ? `<Relationship Id="rIdNum" Type="${R}/numbering" Target="numbering.xml"/>` : ''}${parts.extraRels ?? ''}</Relationships>`,
    ),
    'word/styles.xml': strToU8(`${XML}<w:styles xmlns:w="${W}">${parts.styles ?? ''}</w:styles>`),
    'word/settings.xml': strToU8(
      `${XML}<w:settings xmlns:w="${W}" xmlns:w14="${W14}" xmlns:w15="${W15}">${parts.settings ?? ''}</w:settings>`,
    ),
  };
  if (parts.numbering !== undefined) {
    files['word/numbering.xml'] = strToU8(
      `${XML}<w:numbering xmlns:w="${W}" xmlns:w15="${W15}" xmlns:w16cid="${W16CID}">${parts.numbering}</w:numbering>`,
    );
  }
  for (const [path, xml] of Object.entries(parts.extra ?? {})) files[path] = strToU8(xml);
  return zipSync(files);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph'));
}

function texts(doc: FlowDocumentIR): TextRunNode[] {
  return paragraphs(doc).flatMap((p) => p.children.filter((n): n is TextRunNode => n.kind === 'text'));
}

function settingsOf(doc: FlowDocumentIR): DocxSettingsExtensions | undefined {
  return (doc as FlowDocumentIR & { settingsExtensions?: DocxSettingsExtensions }).settingsExtensions;
}

const GREEK29 = [...'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩabcde'];

describe('Wave 25A: wml-modern-sdt-conflicts-settings', () => {
  it('wml.docxExt.stylesWithEffectsPart: ignores stylesWithEffects and keeps styles.xml', () => {
    const doc = parseDocx(
      makeDocx({
        styles: `<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style>`,
        extraOverrides: `<Override PartName="/word/stylesWithEffects.xml" ContentType="application/vnd.ms-word.stylesWithEffects+xml"/>`,
        extraRels: `<Relationship Id="rIdSWE" Type="http://schemas.microsoft.com/office/2007/relationships/stylesWithEffects" Target="stylesWithEffects.xml"/>`,
        extra: {
          'word/stylesWithEffects.xml': `${XML}<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:jc w:val="right"/></w:pPr></w:style></w:styles>`,
        },
        body: `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p><w:sectPr/>`,
      }),
    );
    expect(paragraphs(doc)[0]?.style.alignment).toBe('center');
  });

  it('wml.docxExt.settingsExtensionElements + docIdPair + conflictMode + chartTracking + imageSaveSettings', () => {
    const settings = `<w15:chartTrackingRefBased w15:val="1"/>
      <w15:docId w15:val="{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}"/>
      <w14:docId w14:val="1A2B3C4D"/>
      <w14:conflictMode w14:val="1"/>
      <w14:discardImageEditingData w14:val="1"/>
      <w14:defaultImageDpi w14:val="220"/>
      <w:doNotAutoCompressPictures w:val="0"/>`;
    const parsed = parseDocxSettingsExtensions(
      parseXml(`${XML}<w:settings xmlns:w="${W}" xmlns:w14="${W14}" xmlns:w15="${W15}">${settings}</w:settings>`),
    );
    expect(parsed.chartTrackingRefBased).toBe(true);
    expect(parsed.w15DocId).toBe('{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}');
    expect(isCanonicalStGuid(parsed.w15DocId!)).toBe(true);
    expect(parsed.w14DocId).toBe('1A2B3C4D');
    expect(parsed.conflictMode).toBe(true);
    expect(parsed.discardImageEditingData).toBe(true);
    expect(parsed.defaultImageDpi).toBe(220);
    expect(parsed.defaultImageDpiExemptions).toEqual(['useLocalDpi', 'doNotAutoCompressPictures']);
    expect(shouldApplyDefaultImageDpi(parsed, false)).toBe(true);
    expect(shouldApplyDefaultImageDpi(parsed, true)).toBe(false);
    expect(parseStGuid('{not-a-guid}')).toBeUndefined();
    expect(parseW14DocId('00000000')).toBeUndefined();
    expect(parseW14DocId('80000000')).toBeUndefined();

    const doc = parseDocx(makeDocx({ settings, body: `<w:p><w:r><w:t>x</w:t></w:r></w:p><w:sectPr/>` }));
    expect(settingsOf(doc)?.w15DocId).toBe('{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}');
    expect(settingsOf(doc)?.w14DocId).toBe('1A2B3C4D');
  });

  it('wml.docxExt.anchorIdAndNoSpellErr: range (0, 0x80000000) and default false', () => {
    const pict = parseXml(
      `<w:pict xmlns:w="${W}" xmlns:w14="${W14}" w14:anchorId="00AABBCC"/>`,
      'pict.xml',
    );
    expect(parseAnchorIdAndNoSpellErr(pict)).toEqual({ anchorId: '00AABBCC', noSpellErr: false });
    const p = parseXml(`<w:p xmlns:w="${W}" xmlns:w14="${W14}" w14:noSpellErr="1"/>`, 'p.xml');
    expect(parseAnchorIdAndNoSpellErr(p).noSpellErr).toBe(true);
    expect(parseAnchorIdAndNoSpellErr(parseXml(`<w:pict xmlns:w="${W}" xmlns:w14="${W14}" w14:anchorId="00000000"/>`)).anchorId).toBeUndefined();
  });

  it('wml.docxExt.sectPrFootnoteColumns: >0 emitted, 0/absent omitted', () => {
    const withCols = parseSectPr(
      parseXml(
        `<w:sectPr xmlns:w="${W}" xmlns:w15="${W15}"><w15:footnoteColumns w:val="2"/></w:sectPr>`,
        'sect.xml',
      ),
    );
    expect(withCols.pageSetup.footnoteColumns).toBe(2);
    const zero = parseSectPr(
      parseXml(`<w:sectPr xmlns:w="${W}" xmlns:w15="${W15}"><w15:footnoteColumns w:val="0"/></w:sectPr>`, 'sect.xml'),
    );
    expect(zero.pageSetup.footnoteColumns).toBeUndefined();
    const doc = parseDocx(
      makeDocx({
        body: `<w:p><w:r><w:t>x</w:t></w:r></w:p><w:sectPr><w15:footnoteColumns w:val="3"/></w:sectPr>`,
      }),
    );
    expect(doc.sections[0]?.pageSetup.footnoteColumns).toBe(3);
  });

  it('wml.docxExt.sdtPrExtensionChildren + appearance + repeatingSection + webExtension + formattingAllowed + entityPicker', () => {
    const sdtPr = parseXml(
      `<w:sdtPr xmlns:w="${W}" xmlns:w14="${W14}" xmlns:w15="${W15}" xmlns:w16sdtfl="${W16SDTFL}">
        <w14:checkbox><w14:checked w14:val="1"/><w14:checkedState w14:val="2612"/><w14:uncheckedState w14:val="2610"/></w14:checkbox>
        <w14:entityPicker/>
        <w15:repeatingSection>
          <w15:sectionTitle w15:val="Row"/>
          <w15:doNotAllowInsertDeleteSection w15:val="1"/>
        </w15:repeatingSection>
        <w15:repeatingSectionItem/>
        <w15:appearance w15:val="tags"/>
        <w15:color w15:val="FF00AA"/>
        <w15:webExtensionCreated w15:val="1"/>
        <w15:webExtensionLinked w15:val="1"/>
        <w16sdtfl:formattingAllowed w16sdtfl:val="1"/>
        <w:lock w:val="sdtContentLocked"/>
      </w:sdtPr>`,
      'sdtPr.xml',
    );
    const ext = parseSdtExtensions(sdtPr);
    expect(ext.checkbox?.checked).toBe(true);
    expect(ext.entityPicker).toBe(true);
    expect(ext.repeatingSection).toEqual({ sectionTitle: 'Row', doNotAllowInsertDeleteSection: true });
    expect(ext.repeatingSectionItem).toBe(true);
    expect(ext.appearance).toBe('tags');
    expect(ext.color).toBe('#ff00aa');
    expect(ext.webExtensionCreated).toBe(true);
    expect(ext.webExtensionLinked).toBeUndefined();
    expect(ext.formattingAllowed).toBe(true);

    const linkedOnly = parseSdtExtensions(
      parseXml(
        `<w:sdtPr xmlns:w="${W}" xmlns:w15="${W15}"><w15:webExtensionsLinked w15:val="1"/></w:sdtPr>`,
        'sdtPr.xml',
      ),
    );
    expect(linkedOnly.webExtensionCreated).toBeUndefined();
    expect(linkedOnly.webExtensionLinked).toBe(true);
  });

  it('wml.docxExt.conflictInsDelWrappers: conflict spans render as tracked ins/del', () => {
    const doc = parseDocx(
      makeDocx({
        body: `<w:p>
          <w14:conflictIns w:author="Ann" w:date="2020-01-01T00:00:00Z" w16du:dateUtc="2020-01-01T08:00:00Z">
            <w:r><w:t>in</w:t></w:r>
          </w14:conflictIns>
          <w14:conflictDel w:author="Bob" w16du:dateUtc="2021-02-02T09:00:00Z">
            <w:r><w:delText>out</w:delText></w:r>
          </w14:conflictDel>
          <w:r><w:t>ok</w:t></w:r>
        </w:p><w:sectPr/>`,
      }),
    );
    const runs = texts(doc);
    expect(runs.map((r) => r.text).join('')).toBe('inoutok');
    expect(runs[0]?.revision).toEqual({ kind: 'ins', author: 'Ann', date: '2020-01-01T08:00:00Z' });
    expect(runs[1]?.revision).toEqual({ kind: 'del', author: 'Bob', date: '2021-02-02T09:00:00Z' });
  });

  it('wml.docxExt.customXmlConflictRanges: range markers are ignored', () => {
    const doc = parseDocx(
      makeDocx({
        body: `<w:p>
          <w14:customXmlConflictInsRangeStart w:id="1" w:author="A"/>
          <w:r><w:t>keep</w:t></w:r>
          <w14:customXmlConflictInsRangeEnd w:id="1"/>
          <w14:customXmlConflictDelRangeStart w:id="2"/>
          <w14:customXmlConflictDelRangeEnd w:id="2"/>
        </w:p><w:sectPr/>`,
      }),
    );
    expect(texts(doc).map((r) => r.text).join('')).toBe('keep');
    expect(doc.diagnostics.filter((d) => d.message.includes('customXmlConflict'))).toEqual([]);
  });

  it('wml.docxExt.w15DataBindingRichText + storeItemChecksum: unescape flattened WML and CRC match', () => {
    const payload = `<w:p xmlns:w="${W}"><w:r><w:t>Rich Hello</w:t></w:r></w:p>`;
    const escaped = payload.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    expect(unescapeRichTextDataBinding(escaped)).toBe(payload);
    const itemXml = `${XML}<ns0:employee xmlns:ns0="${EMP_NS}"><ns0:name>${escaped}</ns0:name></ns0:employee>`;
    const checksum = computeMsoCrc32Base64(strToU8(itemXml));
    expect(storeItemChecksumMatches(checksum, strToU8(itemXml))).toBe(true);
    expect(storeItemChecksumMatches('AAAA', strToU8(itemXml))).toBe(false);

    const sdtPr = parseXml(
      `<w:sdtPr xmlns:w="${W}" xmlns:w15="${W15}" xmlns:w16sdtdh="${W16SDTDH}">
        <w15:dataBinding w15:prefixMappings="xmlns:ns0='${EMP_NS}'" w15:xpath="/ns0:employee[1]/ns0:name[1]" w15:storeItemID="${GUID}" w16sdtdh:storeItemChecksum="${checksum}"/>
      </w:sdtPr>`,
      'sdtPr.xml',
    );
    expect(parseSdtExtensions(sdtPr).dataBinding).toMatchObject({ richText: true, storeItemChecksum: checksum, storeItemID: GUID });

    const doc = parseDocx(
      makeDocx({
        extra: {
          'customXml/itemProps1.xml': `${XML}<ds:datastoreItem xmlns:ds="${DS}" ds:itemID="${GUID}"/>`,
          'customXml/item1.xml': itemXml,
        },
        body: `<w:sdt><w:sdtPr>
          <w15:dataBinding w15:prefixMappings="xmlns:ns0='${EMP_NS}'" w15:xpath="/ns0:employee[1]/ns0:name[1]" w15:storeItemID="${GUID}"/>
        </w:sdtPr><w:sdtContent/></w:sdt><w:sectPr/>`,
      }),
    );
    expect(texts(doc).map((r) => r.text).join('')).toContain('Rich Hello');
  });
});

describe('Wave 25A: wml-word-extensions-2015-2026', () => {
  it('wml.wordExt.calendarUmAlQura: umalqura with hijri fallback', () => {
    expect(resolveCalendarType('umalqura')).toBe('umalqura');
    expect(umAlQuraFallbackCalendar()).toBe('hijri');
    expect(resolveCalendarType(undefined, { fallback: 'hijri' })).toBe('hijri');
  });

  it('wml.wordExt.restartNumberingAfterBreak: list counters reset at the next section', () => {
    const numbering = `<w:abstractNum w:abstractNumId="0" w15:restartNumberingAfterBreak="1">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1" w16cid:durableId="00AABB01"><w:abstractNumId w:val="0"/></w:num>`;
    const defs = parseNumbering(
      `${XML}<w:numbering xmlns:w="${W}" xmlns:w15="${W15}" xmlns:w16cid="${W16CID}">${numbering}</w:numbering>`,
    );
    expect(defs.abstractNums.get('0')?.restartNumberingAfterBreak).toBe(true);
    expect(defs.nums.get('1')?.durableId).toBe('00AABB01');
    expect(parseNumberingDurableId('12345')).toBe('00003039');
    expect(parseNumberingDurableId('7FFFFFFF')).toBeUndefined();

    const state = new NumberingState(defs);
    expect(state.next('1', 0)?.meta.markerText).toBe('1.');
    expect(state.next('1', 0)?.meta.markerText).toBe('2.');
    state.restartAfterSectionBreak();
    expect(state.next('1', 0)?.meta.markerText).toBe('1.');

    const doc = parseDocx(
      makeDocx({
        numbering,
        body: `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr><w:r><w:t>B</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>C</w:t></w:r></w:p>
          <w:sectPr/>`,
      }),
    );
    const markers = paragraphs(doc).map((p) => p.list?.markerText);
    expect(markers[0]).toBe('1.');
    expect(markers[1]).toBe('2.');
    expect(markers[2]).toBe('1.');
  });

  it('wml.wordExt.compatAllowTextAfterFloatingTableBreak / hyphenation / pre2018 iOS Mac layout', () => {
    const xml = parseXml(
      `<w:settings xmlns:w="${W}">
        <w:compat>
          <w:compatSetting w:name="allowTextAfterFloatingTableBreak" w:uri="http://schemas.microsoft.com/office/word" w:val="1"/>
          <w:compatSetting w:name="allowHyphenationAtTrackBottom" w:uri="http://schemas.microsoft.com/office/word" w:val="0"/>
          <w:compatSetting w:name="useWord2013TrackBottomHyphenation" w:uri="http://schemas.microsoft.com/office/word" w:val="0"/>
          <w:compatSetting w:name="usePre2018iOSMacLayout" w:uri="http://schemas.microsoft.com/office/word" w:val="1"/>
        </w:compat>
      </w:settings>`,
    );
    const parsed = parseDocxSettingsExtensions(xml);
    expect(parsed.allowTextAfterFloatingTableBreak).toBe(true);
    expect(parsed.allowHyphenationAtTrackBottom).toBe(false);
    expect(parsed.useWord2013TrackBottomHyphenation).toBe(false);
    expect(parsed.hyphenationTrackBottom).toBe('moveWord');
    expect(parsed.usePre2018iOSMacLayout).toBe(true);

    const allowHyph = parseDocxSettingsExtensions(
      parseXml(
        `<w:settings xmlns:w="${W}"><w:compat>
          <w:compatSetting w:name="allowHyphenationAtTrackBottom" w:uri="http://schemas.microsoft.com/office/word" w:val="1"/>
          <w:compatSetting w:name="useWord2013TrackBottomHyphenation" w:uri="http://schemas.microsoft.com/office/word" w:val="0"/>
        </w:compat></w:settings>`,
      ),
    );
    expect(allowHyph.hyphenationTrackBottom).toBe('allow');

    const absentTrack = parseDocxSettingsExtensions(
      parseXml(
        `<w:settings xmlns:w="${W}"><w:compat>
          <w:compatSetting w:name="allowHyphenationAtTrackBottom" w:uri="http://schemas.microsoft.com/office/word" w:val="0"/>
        </w:compat></w:settings>`,
      ),
    );
    expect(absentTrack.useWord2013TrackBottomHyphenation).toBe(true);
    expect(absentTrack.hyphenationTrackBottom).toBe('moveLine');
  });

  it('wml.wordExt.numFmtStringExtensions: zero-padded decimals and 29-symbol modular alphabet', () => {
    expect(MODULAR_ALPHABET_SIZE).toBe(29);
    expect(GREEK29).toHaveLength(29);
    expect(formatModularAlphabet(1, GREEK29)).toBe('Α');
    expect(formatModularAlphabet(29, GREEK29)).toBe('e');
    expect(formatModularAlphabet(30, GREEK29)).toBe('ΑΑ');
    expect(formatDecimalZeroPad(7, 3)).toBe('007');
    expect(formatDecimalZeroPad(99, 3)).toBe('099');
    expect(formatDecimalZeroPad(100, 3)).toBe('100');
    expect(formatNumber(5, 'decimalZero')).toBe('05');
    expect(formatNumber(12, '001')).toBe('012');
    expect(formatNumber(12, 'decimalZero3')).toBe('012');
    expect(formatNumber(8, '0001')).toBe('0008');
    expect(formatNumber(8, 'decimalZero5')).toBe('00008');
    expect(formatNumber(10000, '00001')).toBe('10000');
  });

  it('wml.wordExt.symExExtendedSymbol: long-hex code points beyond the BMP', () => {
    expect(decodeSymExChar('1F600')).toBe(String.fromCodePoint(0x1f600));
    expect(parseLongHexNumber('1F600')).toBe(0x1f600);
    const doc = parseDocx(
      makeDocx({
        body: `<w:p><w:r><w16se:symEx w16se:font="Segoe UI Emoji" w16se:char="1F600"/></w:r></w:p><w:sectPr/>`,
      }),
    );
    expect(texts(doc)[0]?.text).toBe(String.fromCodePoint(0x1f600));
  });

  it('wml.wordExt.glowAndShadowEffects + reflection + textFill/outline + scene3d + props3d + enumerations', () => {
    expect(validateCompoundLine('thickThin')).toBe('thickThin');
    expect(validateCompoundLine('nope')).toBeUndefined();
    expect(validateLineCap('rnd')).toBe('rnd');
    expect(validatePenAlignment('in')).toBe('in');
    expect(validateRectAlignment('br')).toBe('br');

    const rPr = parseXml(
      `<w:rPr xmlns:w="${W}" xmlns:w14="${W14}">
        <w14:glow w14:rad="127000"><w14:srgbClr w14:val="FF0000"/></w14:glow>
        <w14:shadow w14:blurRad="50800" w14:dist="63500" w14:dir="2700000" w14:sx="-100000" w14:sy="100000" w14:algn="br">
          <w14:srgbClr w14:val="0000FF"/>
        </w14:shadow>
        <w14:reflection w14:stA="50000" w14:endA="0" w14:dist="0"/>
        <w14:textFill><w14:solidFill><w14:srgbClr w14:val="112233"/></w14:solidFill></w14:textFill>
        <w14:textOutline w14:w="25400" w14:cap="sq" w14:cmpd="dbl" w14:algn="in">
          <w14:solidFill><w14:srgbClr w14:val="00FF00"/></w14:solidFill>
        </w14:textOutline>
        <w14:scene3d>
          <w14:camera w14:prst="orthographicFront"/>
          <w14:lightRig w14:rig="balanced" w14:dir="tl"><w14:rot w14:lat="0" w14:lon="0" w14:rev="0"/></w14:lightRig>
        </w14:scene3d>
        <w14:props3d w14:extrusionH="12700" w14:contourW="0" w14:prstMaterial="warmMatte">
          <w14:bevelT w14:prst="angle" w14:w="100" w14:h="100"/>
        </w14:props3d>
      </w:rPr>`,
      'rPr.xml',
    );
    const effects = parseW14TextEffects(rPr);
    expect(effects?.glow?.rad).toBe(127000);
    expect(effects?.glow?.color?.srgb).toBe('#ff0000');
    expect(effects?.shadow?.algn).toBe('br');
    expect(effects?.shadow?.sx).toBe(-1);
    expect(effects?.textFill?.kind).toBe('solid');
    expect(effects?.textOutline?.join).toBe('bevel');
    expect(effects?.textOutline?.cmpd).toBe('dbl');
    expect(effects?.textOutline?.cap).toBe('sq');
    expect(effects?.scene3d?.cameraPrst).toBe('orthographicFront');
    expect(effects?.scene3d?.lightRig).toBe('balanced');
    expect(effects?.props3d?.prstMaterial).toBe('warmMatte');
    expect(effects?.props3d?.bevelT?.prst).toBe('angle');
    expect(effects?.props3d?.extrusionClr?.srgb).toBe('#000000');

    const emptyFill = parseW14TextEffects(
      parseXml(`<w:rPr xmlns:w="${W}" xmlns:w14="${W14}"><w14:textFill/></w:rPr>`, 'rPr.xml'),
    );
    expect(emptyFill?.textFill).toEqual({ kind: 'solid', color: { srgb: '#000000' } });

    const style = applyW14TextEffectsToStyle({}, effects);
    expect(style.color).toBe('#112233');
    expect(style.textOutlineColor).toBe('#00ff00');
    expect(style.textEffect).toBe('outline');
    expect(style.textShadowCss).toContain('drop-shadow');

    const doc = parseDocx(
      makeDocx({
        body: `<w:p><w:r>
          <w:rPr>
            <w14:textFill><w14:solidFill><w14:srgbClr w14:val="AA00AA"/></w14:solidFill></w14:textFill>
            <w14:glow w14:rad="127000"><w14:srgbClr w14:val="00FF00"/></w14:glow>
          </w:rPr>
          <w:t>fx</w:t>
        </w:r></w:p><w:sectPr/>`,
      }),
    );
    expect(texts(doc)[0]?.style.color).toBe('#aa00aa');
    expect(texts(doc)[0]?.style.textShadowCss).toContain('drop-shadow');
  });

  it('wml.wordExt.extensionListStructure + commentsExtensibleStructure + dateUtc + commentEntityInfo', () => {
    const xml = parseXml(
      `${XML}<w16cex:commentsExtensible xmlns:w16cex="${W16CEX}" xmlns:w16="${W16}" xmlns:w16cei="${W16CEI}">
        <w16cex:commentExtensible w16cex:durableId="1A000001" w16cex:dateUtc="2024-03-04T05:06:07Z" w16cex:intelligentPlaceholder="1">
          <w16:extLst>
            <w16:ext uri="${W16_REACTIONS_URI}">
              <reactions><reaction type="like" userId="u1"/></reactions>
            </w16:ext>
            <w16:ext uri="{DEADBEEF-0000-0000-0000-000000000000}"><unknownPayload keep="1"/></w16:ext>
          </w16:extLst>
          <w16cei:commentEntityInfo w16cei:entityType="3"/>
        </w16cex:commentExtensible>
      </w16cex:commentsExtensible>`,
      'cex.xml',
    );
    const part = parseCommentsExtensibleRoot(xml);
    expect(part.comments[0]?.durableId).toBe('1A000001');
    expect(part.comments[0]?.dateUtc).toBe('2024-03-04T05:06:07Z');
    expect(part.comments[0]?.intelligentPlaceholder).toBe(true);
    expect(part.comments[0]?.reactions).toEqual([{ type: 'like', userId: 'u1' }]);
    expect(part.comments[0]?.entityInfo?.entityType).toBe(3);
    expect(part.comments[0]?.extLst?.extensions.some((e) => e.uri.toUpperCase().includes('DEADBEEF'))).toBe(true);
    expect(parseW16ExtLst(xml)?.extensions.length ?? part.comments[0]?.extLst?.extensions.length).toBeGreaterThan(0);
    expect(parseCommentEntityInfo(parseXml(`<w16cei:commentEntityInfo xmlns:w16cei="${W16CEI}"/>`))?.entityType).toBe(0);

    const ins = parseXml(
      `<w:ins xmlns:w="${W}" xmlns:w16du="${W16DU}" w:date="2020-01-01T00:00:00Z" w16du:dateUtc="2020-01-01T08:00:00Z"/>`,
    );
    expect(resolveRevisionDate(ins)).toBe('2020-01-01T08:00:00Z');
    applyWordExtensionMarkup(ins);
    expect(resolveRevisionDate(ins)).toBe('2020-01-01T08:00:00Z');

    const commentsXml = `${XML}<w:comments xmlns:w="${W}" xmlns:w14="${W14}">
      <w:comment w:id="0" w:author="Ann" w:date="2020-01-01T00:00:00Z">
        <w:p w14:paraId="1A000001"><w:r><w:t>Placeholder body</w:t></w:r></w:p>
      </w:comment>
      <w:comment w:id="1" w:author="Bob">
        <w:p w14:paraId="1A000002"><w:r><w:t>Reply stays</w:t></w:r></w:p>
      </w:comment>
    </w:comments>`;
    const doc = parseDocx(
      makeDocx({
        extraOverrides: [
          `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`,
          `<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>`,
          `<Override PartName="/word/commentsIds.xml" ContentType="application/vnd.ms-word.commentsIds+xml"/>`,
          `<Override PartName="/word/commentsExtensible.xml" ContentType="application/vnd.ms-word.commentsExtensible+xml"/>`,
        ].join(''),
        extraRels: [
          `<Relationship Id="rIdC" Type="${R}/comments" Target="comments.xml"/>`,
          `<Relationship Id="rIdCE" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>`,
          `<Relationship Id="rIdCI" Type="http://schemas.microsoft.com/office/2016/09/relationships/commentsIds" Target="commentsIds.xml"/>`,
          `<Relationship Id="rIdCX" Type="http://schemas.microsoft.com/office/2018/09/relationships/commentsExtensible" Target="commentsExtensible.xml"/>`,
        ].join(''),
        extra: {
          'word/comments.xml': commentsXml,
          'word/commentsExtended.xml': `${XML}<w15:commentsEx xmlns:w15="${W15}">
            <w15:commentEx w15:paraId="1A000001"/>
            <w15:commentEx w15:paraId="1A000002" w15:paraIdParent="1A000001"/>
          </w15:commentsEx>`,
          'word/commentsIds.xml': `${XML}<w16cid:commentsIds xmlns:w16cid="${W16CID}">
            <w16cid:commentId w16cid:paraId="1A000001" w16cid:durableId="1A000001"/>
            <w16cid:commentId w16cid:paraId="1A000002" w16cid:durableId="1A000002"/>
          </w16cid:commentsIds>`,
          'word/commentsExtensible.xml': `${XML}<w16cex:commentsExtensible xmlns:w16cex="${W16CEX}" xmlns:w16="${W16}" xmlns:w16cei="${W16CEI}">
            <w16cex:commentExtensible w16cex:durableId="1A000001" w16cex:dateUtc="2024-03-04T05:06:07Z" w16cex:intelligentPlaceholder="1">
              <w16:extLst><w16:ext uri="${W16_REACTIONS_URI}"><reactions><reaction type="heart" userId="u2"/></reactions></w16:ext></w16:extLst>
              <w16cei:commentEntityInfo w16cei:entityType="2"/>
            </w16cex:commentExtensible>
            <w16cex:commentExtensible w16cex:durableId="1A000002" w16cex:intelligentPlaceholder="1"/>
          </w16cex:commentsExtensible>`,
        },
        body: `<w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr/>`,
      }),
    );
    const comments = doc.comments as Readonly<Record<string, ModernCommentEntry>> | undefined;
    expect(comments?.['0']?.text).toBe('');
    expect(comments?.['0']?.date).toBe('2024-03-04T05:06:07Z');
    expect(comments?.['0']?.dateUtc).toBe('2024-03-04T05:06:07Z');
    expect(comments?.['0']?.intelligentPlaceholder).toBe(true);
    expect(comments?.['0']?.reactions).toEqual([{ type: 'heart', userId: 'u2' }]);
    expect(comments?.['0']?.entityType).toBe(2);
    expect(comments?.['1']?.text).toBe('Reply stays');
    expect(comments?.['1']?.parentId).toBe('0');
    expect(Object.keys(comments?.['0'] ?? {})).toEqual(expect.arrayContaining(['id', 'text', 'author', 'date']));
    expect(Object.keys(comments?.['0'] ?? {}).includes('paraId')).toBe(false);
    expect(Object.keys(comments?.['0'] ?? {}).includes('entityType')).toBe(false);
  });
});
