import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocx } from '../src/formats/docx/index.js';
import type { ModernCommentEntry } from '../src/formats/docx/comments.js';
import {
  HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT,
  HTML_PARAGRAPH_AUTO_SPACING_PT,
  parseParagraphProps,
  parseRunProps,
} from '../src/formats/docx/styles.js';
import { parseXml } from '../src/xml/parser.js';
import type { FlowDocumentIR, ParagraphBlock, TextRunNode } from '../src/ir/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
const W16CID = 'http://schemas.microsoft.com/office/word/2016/wordml/cid';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const DS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const GUID = '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}';
const EMP_NS = 'http://example.com/emp';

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
      `${XML}<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="${W14}"><w:body>${parts.body}<w:sectPr/></w:body></w:document>`,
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

function firstText(doc: FlowDocumentIR): TextRunNode | undefined {
  return paragraphs(doc)
    .flatMap((p) => p.children)
    .find((n): n is TextRunNode => n.kind === 'text');
}

function pPrSpacing(xml: string) {
  return parseParagraphProps(parseXml(`<w:pPr xmlns:w="${W}">${xml}</w:pPr>`, 'pPr.xml'), undefined);
}

describe('Wave 18B: §17.3.1.33 beforeAutospacing / afterAutospacing', () => {
  it('uses 14pt HTML auto spacing and ignores explicit w:before / w:after on the same element', () => {
    expect(pPrSpacing('<w:spacing w:beforeAutospacing="1" w:afterAutospacing="1"/>')).toMatchObject({
      spaceBeforePt: HTML_PARAGRAPH_AUTO_SPACING_PT,
      spaceAfterPt: HTML_PARAGRAPH_AUTO_SPACING_PT,
      beforeAutospacing: true,
      afterAutospacing: true,
    });
    expect(
      pPrSpacing('<w:spacing w:before="40" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"/>'),
    ).toMatchObject({
      spaceBeforePt: HTML_PARAGRAPH_AUTO_SPACING_PT,
      spaceAfterPt: HTML_PARAGRAPH_AUTO_SPACING_PT,
    });
    expect(
      pPrSpacing('<w:spacing w:before="40" w:beforeAutospacing="0" w:after="100" w:afterAutospacing="false"/>'),
    ).toMatchObject({ spaceBeforePt: 2, spaceAfterPt: 5, beforeAutospacing: false, afterAutospacing: false });
  });

  it('honours htmlAutoSpacingPt=5 (100 twips) when passed to parseParagraphProps', () => {
    const pPr = parseXml(
      `<w:pPr xmlns:w="${W}"><w:spacing w:before="2400" w:beforeAutospacing="1" w:after="2400" w:afterAutospacing="true"/></w:pPr>`,
      'pPr.xml',
    );
    expect(parseParagraphProps(pPr, undefined, { htmlAutoSpacingPt: HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT })).toMatchObject({
      spaceBeforePt: 5,
      spaceAfterPt: 5,
    });
  });

  it('inherits style autospacing and only yields to explicit w:before when autospacing is cleared', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Web"><w:name w:val="Web"/><w:pPr><w:spacing w:before="40" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"/></w:pPr></w:style>`;
    const inherited = parseDocx(
      makeDocx({
        styles,
        body: `<w:p><w:pPr><w:pStyle w:val="Web"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>
               <w:p><w:pPr><w:pStyle w:val="Web"/><w:spacing w:before="40" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"/></w:pPr><w:r><w:t>b</w:t></w:r></w:p>
               <w:p><w:pPr><w:pStyle w:val="Web"/><w:spacing w:before="40" w:beforeAutospacing="0" w:after="60" w:afterAutospacing="false"/></w:pPr><w:r><w:t>c</w:t></w:r></w:p>`,
      }),
    );
    const [a, b, c] = paragraphs(inherited);
    expect(a?.style).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
    expect(b?.style).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
    expect(c?.style).toMatchObject({ spaceBeforePt: 2, spaceAfterPt: 3 });
  });

  it('uses 5pt auto spacing when w:doNotUseHTMLParagraphAutoSpacing is set in settings.xml', () => {
    const doc = parseDocx(
      makeDocx({
        settings: `<w:compat><w:doNotUseHTMLParagraphAutoSpacing/></w:compat>`,
        body: `<w:p><w:pPr><w:spacing w:before="2400" w:beforeAutospacing="1" w:after="40" w:afterAutospacing="1"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`,
      }),
    );
    expect(paragraphs(doc)[0]?.style).toMatchObject({
      spaceBeforePt: HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT,
      spaceAfterPt: HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT,
    });
  });

  it('keeps 14pt auto spacing when the compat flag is absent', () => {
    const doc = parseDocx(
      makeDocx({
        body: `<w:p><w:pPr><w:spacing w:beforeAutospacing="1" w:afterAutospacing="on"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`,
      }),
    );
    expect(paragraphs(doc)[0]?.style).toMatchObject({ spaceBeforePt: 14, spaceAfterPt: 14 });
  });
});

describe('Wave 18B: live commentsExtended / commentsIds / people', () => {
  const commentParts = {
    extraOverrides: [
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`,
      `<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>`,
      `<Override PartName="/word/commentsIds.xml" ContentType="application/vnd.ms-word.commentsIds+xml"/>`,
      `<Override PartName="/word/people.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml"/>`,
    ].join(''),
    extraRels: [
      `<Relationship Id="rIdC" Type="${R}/comments" Target="comments.xml"/>`,
      `<Relationship Id="rIdCE" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>`,
      `<Relationship Id="rIdCI" Type="http://schemas.microsoft.com/office/2016/09/relationships/commentsIds" Target="commentsIds.xml"/>`,
      `<Relationship Id="rIdP" Type="http://schemas.microsoft.com/office/2011/relationships/people" Target="people.xml"/>`,
    ].join(''),
    extra: {
      'word/comments.xml': `${XML}<w:comments xmlns:w="${W}" xmlns:w14="${W14}">
        <w:comment w:id="0" w:author="Alice" w:initials="AA" w:date="2026-01-05T10:00:00Z">
          <w:p w14:paraId="1A000001"><w:r><w:t>Root question?</w:t></w:r></w:p>
        </w:comment>
        <w:comment w:id="1" w:author="Bob" w:initials="BB">
          <w:p w14:paraId="1A000002"><w:r><w:t>Threaded answer.</w:t></w:r></w:p>
        </w:comment>
      </w:comments>`,
      'word/commentsExtended.xml': `${XML}<w15:commentsEx xmlns:w15="${W15}">
        <w15:commentEx w15:paraId="1A000001" w15:done="0"/>
        <w15:commentEx w15:paraId="1A000002" w15:paraIdParent="1A000001" w15:done="1"/>
      </w15:commentsEx>`,
      'word/commentsIds.xml': `${XML}<w16cid:commentsIds xmlns:w16cid="${W16CID}">
        <w16cid:commentId w16cid:paraId="1A000001" w16cid:durableId="5A5A0001"/>
        <w16cid:commentId w16cid:paraId="1A000002" w16cid:durableId="5A5A0002"/>
      </w16cid:commentsIds>`,
      'word/people.xml': `${XML}<w15:people xmlns:w15="${W15}">
        <w15:person w15:author="Alice"><w15:presenceInfo w15:providerId="AD" w15:userId="alice@example.com"/></w15:person>
        <w15:person w15:author="Bob"><w15:presenceInfo w15:providerId="AD" w15:userId="bob@example.com"/></w15:person>
      </w15:people>`,
    },
    body: `<w:p><w:r><w:t>Body</w:t></w:r></w:p>`,
  } satisfies DocxParts;

  it('threads paraIdParent, marks done="1" resolved, and attaches paraId / durableId / people', () => {
    const doc = parseDocx(makeDocx(commentParts));
    const comments = doc.comments as Readonly<Record<string, ModernCommentEntry>> | undefined;
    expect(comments?.['0']).toMatchObject({
      id: '0',
      author: 'Alice',
      text: 'Root question?',
      paraId: '1A000001',
      durableId: '5A5A0001',
      providerId: 'AD',
      userId: 'alice@example.com',
    });
    expect(comments?.['0']?.parentId).toBeUndefined();
    expect(comments?.['0']?.resolved).toBeUndefined();
    expect(comments?.['1']).toMatchObject({
      id: '1',
      author: 'Bob',
      text: 'Threaded answer.',
      parentId: '0',
      resolved: true,
      paraId: '1A000002',
      durableId: '5A5A0002',
      providerId: 'AD',
      userId: 'bob@example.com',
    });
  });
});

describe('Wave 18B: live customXml dataBinding', () => {
  const binding = `<w:dataBinding w:prefixMappings="xmlns:ns0='${EMP_NS}'" w:xpath="/ns0:employee[1]/ns0:name[1]" w:storeItemID="${GUID}"/>`;
  const itemParts = {
    extra: {
      'customXml/itemProps1.xml': `${XML}<ds:datastoreItem xmlns:ds="${DS}" ds:itemID="${GUID}"/>`,
      'customXml/item1.xml': `${XML}<ns0:employee xmlns:ns0="${EMP_NS}"><ns0:name>Ada Lovelace</ns0:name></ns0:employee>`,
    },
  };

  it('fills an empty bound SDT from customXml item xpath', () => {
    const doc = parseDocx(
      makeDocx({
        ...itemParts,
        body: `<w:sdt><w:sdtPr>${binding}</w:sdtPr><w:sdtContent/></w:sdt>`,
      }),
    );
    expect(paragraphs(doc).map((p) => p.children.filter((c): c is TextRunNode => c.kind === 'text').map((t) => t.text).join('')).join('')).toContain(
      'Ada Lovelace',
    );
  });

  it('replaces placeholder SDT content (showingPlcHdr) from the bound payload', () => {
    const doc = parseDocx(
      makeDocx({
        ...itemParts,
        body: `<w:sdt><w:sdtPr><w:showingPlcHdr/>${binding}</w:sdtPr><w:sdtContent><w:p><w:r><w:t>Click here</w:t></w:r></w:p></w:sdtContent></w:sdt>`,
      }),
    );
    const text = paragraphs(doc)
      .flatMap((p) => p.children.filter((c): c is TextRunNode => c.kind === 'text').map((t) => t.text))
      .join('');
    expect(text).toContain('Ada Lovelace');
    expect(text).not.toContain('Click here');
  });

  it('does not overwrite a bound SDT that already has real content', () => {
    const doc = parseDocx(
      makeDocx({
        ...itemParts,
        body: `<w:sdt><w:sdtPr>${binding}</w:sdtPr><w:sdtContent><w:p><w:r><w:t>Typed by user</w:t></w:r></w:p></w:sdtContent></w:sdt>`,
      }),
    );
    const text = paragraphs(doc)
      .flatMap((p) => p.children.filter((c): c is TextRunNode => c.kind === 'text').map((t) => t.text))
      .join('');
    expect(text).toContain('Typed by user');
    expect(text).not.toContain('Ada Lovelace');
  });
});

describe('Wave 18B: live rPrChange / pPrChange revisionView', () => {
  const body = `<w:p>
    <w:pPr>
      <w:jc w:val="center"/>
      <w:pPrChange w:id="0" w:author="A"><w:pPr><w:jc w:val="left"/></w:pPr></w:pPrChange>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:b/>
        <w:sz w:val="48"/>
        <w:rPrChange w:id="1" w:author="A"><w:rPr><w:i/><w:sz w:val="20"/></w:rPr></w:rPrChange>
      </w:rPr>
      <w:t>Hello</w:t>
    </w:r>
  </w:p>`;

  it('final view (default) uses accepted outer rPr / pPr', () => {
    const doc = parseDocx(makeDocx({ body }));
    expect(paragraphs(doc)[0]?.style.alignment).toBe('center');
    const run = firstText(doc);
    expect(run?.style).toMatchObject({ bold: true, fontSizePt: 24 });
    expect(run?.style.italic).toBeUndefined();
  });

  it('original view applies w:rPrChange / w:pPrChange snapshots', () => {
    const doc = parseDocx(makeDocx({ body }), { revisionView: 'original' });
    expect(paragraphs(doc)[0]?.style.alignment).toBe('left');
    const run = firstText(doc);
    expect(run?.style.italic).toBe(true);
    expect(run?.style.fontSizePt).toBe(10);
  });

  it('parseRunProps({ showOriginal: true }) still snapshots nested rPrChange', () => {
    const rPr = parseXml(
      `<w:rPr xmlns:w="${W}"><w:sz w:val="24"/><w:rPrChange w:id="1" w:author="A"><w:rPr><w:sz w:val="20"/></w:rPr></w:rPrChange></w:rPr>`,
      'rPr.xml',
    );
    expect(parseRunProps(rPr, undefined).fontSizePt).toBe(12);
    expect(parseRunProps(rPr, undefined, { showOriginal: true }).fontSizePt).toBe(10);
  });
});

describe('Wave 18B: vendored modern-comments-rprchange.docx', () => {
  const vendored = join(
    repoRoot,
    'tools/validation/vendor/office-format-facts/corpus/docx/modern-comments-rprchange.docx',
  );

  it('parses threaded resolved comments and original italic vs final bold', () => {
    if (!existsSync(vendored)) return;
    const bytes = new Uint8Array(readFileSync(vendored));
    const finalDoc = parseDocx(bytes);
    const comments = finalDoc.comments as Readonly<Record<string, ModernCommentEntry>> | undefined;
    expect(comments?.['0']).toMatchObject({ author: 'Reviewer', text: 'Check bold formatting', resolved: true, paraId: '22222222' });
    expect(comments?.['1']).toMatchObject({
      author: 'Author',
      text: 'Confirmed bold',
      parentId: '0',
      resolved: true,
      paraId: '33333333',
    });
    const finalRun = firstText(finalDoc);
    expect(finalRun?.style.bold).toBe(true);
    expect(finalRun?.text).toContain('Bold final view');

    const originalDoc = parseDocx(bytes, { revisionView: 'original' });
    expect(firstText(originalDoc)?.style.italic).toBe(true);
  });
});
