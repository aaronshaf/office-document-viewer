import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readArchive } from '../src/archive/zip.js';
import { parseOdf14PackageAudit } from '../src/formats/odf/odf14Metadata.js';
import { parseOdt } from '../src/formats/odf/odt.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { parseChartStyleAndColorStyle, parsePmlModernComments, parsePmlZoomAndTracks } from '../src/formats/pptx/modern.js';
import { validateDocumentIR, type PresentationIR } from '../src/index.js';
import { parseXml } from '../src/xml/parser.js';

const OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
const XLINK = 'http://www.w3.org/1999/xlink';
const MANIFEST = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const XADES = 'http://uri.etsi.org/01903/v1.3.2#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const PKG = 'http://docs.oasis-open.org/ns/office/1.2/meta/pkg#';
const XFORMS = 'http://www.w3.org/2002/xforms';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const P188 = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const CS = 'http://schemas.microsoft.com/office/drawing/2012/chartStyle';
const C15 = 'http://schemas.microsoft.com/office/drawing/2012/chart';

function zip(parts: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) files[name] = strToU8(body);
  return zipSync(files);
}

function contentXml(version?: string): string {
  const ver = version === undefined ? '' : ` office:version="${version}"`;
  return `<?xml version="1.0"?>
<office:document-content xmlns:office="${OFFICE}" xmlns:text="${TEXT}"${ver}>
  <office:body><office:text><text:p>Hello</text:p></office:text></office:body>
</office:document-content>`;
}

function manifestXml(version: string, body = ''): string {
  return `<?xml version="1.0"?>
<manifest:manifest xmlns:manifest="${MANIFEST}" manifest:version="${version}">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  ${body}
</manifest:manifest>`;
}

describe('ODF 1.4 package audit', () => {
  it('reads version 1.4, AES-GCM / Argon2id, signatures, RDF, linked sections, and XForms', () => {
    const content = `<?xml version="1.0"?>
<office:document-content xmlns:office="${OFFICE}" xmlns:text="${TEXT}" xmlns:xlink="${XLINK}" xmlns:xforms="${XFORMS}" office:version="1.4">
  <office:body><office:text>
    <text:section text:name="Chapter">
      <text:section-source xlink:href="http://example.test/ch.odt" text:section-name="Body" xlink:type="simple"/>
      <text:p>Cached chapter</text:p>
    </text:section>
    <office:forms>
      <xforms:model id="m1"><xforms:instance><data/></xforms:instance></xforms:model>
    </office:forms>
  </office:text></office:body>
</office:document-content>`;
    const manifest = `<?xml version="1.0"?>
<manifest:manifest xmlns:manifest="${MANIFEST}" manifest:version="1.4">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text-master"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml">
    <manifest:encryption-data>
      <manifest:algorithm manifest:algorithm-name="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
      <manifest:key-derivation manifest:key-derivation-name="Argon2id"/>
    </manifest:encryption-data>
  </manifest:file-entry>
</manifest:manifest>`;
    const signatures = `<?xml version="1.0"?>
<dsig:document-signatures xmlns:dsig="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0" xmlns:ds="${DS}" xmlns:xades="${XADES}">
  <ds:Signature Id="sig1">
    <ds:SignedInfo>
      <ds:Reference URI="content.xml">
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:Object><xades:QualifyingProperties><xades:SignedProperties><xades:SignedSignatureProperties>
      <xades:SigningTime>2024-06-01T12:00:00Z</xades:SigningTime>
    </xades:SignedSignatureProperties></xades:SignedProperties></xades:QualifyingProperties></ds:Object>
  </ds:Signature>
  <ds:Signature Id="sig2">
    <ds:SignedInfo>
      <ds:Reference URI="styles.xml">
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
      </ds:Reference>
      <ds:Reference URI="meta.xml">
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha512"/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:Object><xades:SigningTime>2024-06-02T08:30:00Z</xades:SigningTime></ds:Object>
  </ds:Signature>
</dsig:document-signatures>`;
    const rdf = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="${RDF}" xmlns:pkg="${PKG}">
  <pkg:Document rdf:about="urn:odf:package">
    <pkg:hasPart rdf:resource="content.xml"/>
    <pkg:hasPart rdf:resource="styles.xml"/>
  </pkg:Document>
  <pkg:MetadataFile rdf:about="meta.rdf"/>
</rdf:RDF>`;

    const audit = parseOdf14PackageAudit(
      readArchive(
        zip({
          mimetype: 'application/vnd.oasis.opendocument.text-master',
          'content.xml': content,
          'META-INF/manifest.xml': manifest,
          'META-INF/documentsignatures.xml': signatures,
          'manifest.rdf': rdf,
        }),
      ),
    );

    expect(audit.officeVersion).toBe('1.4');
    expect(audit.manifestVersion).toBe('1.4');
    expect(audit.isOdf14).toBe(true);
    expect(audit.masterDocument).toBe(true);
    expect(audit.xformsModel).toBe(true);
    expect(audit.encryption).toMatchObject({
      aesGcm: true,
      argon2id: true,
      algorithms: ['http://www.w3.org/2009/xmlenc11#aes256-gcm'],
      keyDerivations: ['Argon2id'],
    });
    expect(audit.signatures).toEqual({
      count: 2,
      digestMethods: ['http://www.w3.org/2001/04/xmlenc#sha256', 'http://www.w3.org/2001/04/xmlenc#sha512'],
      signingDates: ['2024-06-01T12:00:00Z', '2024-06-02T08:30:00Z'],
    });
    expect(audit.rdf.documents).toEqual(['urn:odf:package']);
    expect(audit.rdf.metadataFiles).toEqual(['meta.rdf']);
    expect(audit.rdf.hasPart).toEqual([
      { subject: 'urn:odf:package', resource: 'content.xml' },
      { subject: 'urn:odf:package', resource: 'styles.xml' },
    ]);
    expect(audit.linkedSections).toEqual([
      { name: 'Chapter', href: 'http://example.test/ch.odt', sectionName: 'Body' },
    ]);
  });

  it('reads rdf:type documents and does not treat PBKDF2 / AES-CBC as AES-GCM or Argon2id', () => {
    const rdf = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="${RDF}" xmlns:pkg="${PKG}">
  <rdf:Description rdf:about="urn:doc">
    <rdf:type rdf:resource="${PKG}Document"/>
    <pkg:hasPart><pkg:MetadataFile rdf:about="extra.rdf"/></pkg:hasPart>
  </rdf:Description>
</rdf:RDF>`;
    const manifest = `<?xml version="1.0"?>
<manifest:manifest xmlns:manifest="${MANIFEST}" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml">
    <manifest:encryption-data>
      <manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
      <manifest:key-derivation manifest:key-derivation-name="PBKDF2"/>
    </manifest:encryption-data>
  </manifest:file-entry>
</manifest:manifest>`;
    const audit = parseOdf14PackageAudit(
      readArchive(zip({ 'manifest.rdf': rdf, 'META-INF/manifest.xml': manifest, 'notes.odm': 'placeholder' })),
    );
    expect(audit.isOdf14).toBe(false);
    expect(audit.masterDocument).toBe(true);
    expect(audit.rdf.documents).toEqual(['urn:doc']);
    expect(audit.rdf.metadataFiles).toEqual(['extra.rdf']);
    expect(audit.rdf.hasPart).toEqual([{ subject: 'urn:doc', resource: 'extra.rdf' }]);
    expect(audit.encryption).toMatchObject({ aesGcm: false, argon2id: false });
  });

  it('preserves office:version 1.4 from content or manifest without info diagnostics', () => {
    const fromContent = parseOdt(
      zip({
        mimetype: 'application/vnd.oasis.opendocument.text',
        'content.xml': contentXml('1.4'),
        'META-INF/manifest.xml': manifestXml('1.2'),
      }),
    );
    expect(fromContent.metadata.officeVersion).toBe('1.4');
    expect(fromContent.diagnostics.filter((d) => d.severity === 'info')).toEqual([]);
    expect(() => validateDocumentIR(fromContent)).not.toThrow();

    const fromManifest = parseOdt(
      zip({
        mimetype: 'application/vnd.oasis.opendocument.text',
        'content.xml': contentXml(),
        'META-INF/manifest.xml': manifestXml('1.4'),
      }),
    );
    expect(fromManifest.metadata.officeVersion).toBe('1.4');
    expect(fromManifest.diagnostics.filter((d) => d.severity === 'info')).toEqual([]);
    expect(fromManifest.diagnostics).toEqual([]);
  });
});

const MODERN_COMMENTS = `<?xml version="1.0"?>
<p188:cmLst xmlns:a="${A}" xmlns:r="${R}" xmlns:p188="${P188}" xmlns:t="http://schemas.microsoft.com/office/tasks/2019/main" xmlns:pr="http://schemas.microsoft.com/office/powerpoint/2022/03/main">
  <p188:cm id="{C1}" authorId="{AUTH-1}" created="2024-05-01T10:00:00.000" status="resolved">
    <p188:pos x="1270000" y="635000"/>
    <p188:replyLst>
      <p188:reply id="{R1}" authorId="{AUTH-2}" created="2024-05-02T09:00:00.000" status="closed">
        <p188:txBody><a:bodyPr/><a:p><a:r><a:t>Agreed</a:t></a:r></a:p></p188:txBody>
        <pr:reactions><pr:rxn type="🎉"><pr:instance time="2024-05-02T09:00:00Z" authorId="{AUTH-2}"/></pr:rxn></pr:reactions>
      </p188:reply>
      <p188:reply id="{R2}" authorId="{MISSING}" created="2024-05-03T09:00:00.000">
        <p188:txBody><a:bodyPr/><a:p><a:r><a:t>Anon</a:t></a:r></a:p></p188:txBody>
      </p188:reply>
    </p188:replyLst>
    <p188:txBody><a:bodyPr/><a:p><a:r><a:t>First</a:t></a:r></a:p><a:p><a:r><a:t>line two</a:t></a:r></a:p></p188:txBody>
    <p188:reactionLst><p188:reaction emoji="👍" count="2"/></p188:reactionLst>
    <t:task assignedTo="{AUTH-2} {AUTH-1}" title="Review" complete="50" startDate="2024-05-01" dueDate="2024-06-01"/>
  </p188:cm>
</p188:cmLst>`;

const MODERN_AUTHORS = `<?xml version="1.0"?>
<p188:authorLst xmlns:p188="${P188}">
  <p188:author id="{auth-1}" name="Ada Lovelace" initials="AL" userId="ada" providerId="None"/>
  <p188:author id="{AUTH-2}" name="Grace Hopper" initials="GH" userId="grace" providerId="None"/>
</p188:authorLst>`;

function slidePackage(slideRels: string, extra: Record<string, string>, slideExtra = ''): Uint8Array {
  const slide = `<?xml version="1.0"?>
<p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:p188="${P188}">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  ${slideExtra}
</p:sld>`;
  return zip({
    '[Content_Types].xml': `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="${REL}">${slideRels}</Relationships>`,
    ...extra,
  });
}

describe('PML modern comments, zoom, and chart 2012 styles', () => {
  it('parses p188 comments, authors, status, replies, reactions, and tasks', () => {
    const archive = readArchive(
      zip({
        'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment1.xml"/></Relationships>`,
        'ppt/comments/modernComment1.xml': MODERN_COMMENTS,
        'ppt/authors.xml': MODERN_AUTHORS,
      }),
    );
    const comments = parsePmlModernComments(archive, 'ppt/slides/slide1.xml');
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      id: '{C1}',
      authorId: '{AUTH-1}',
      author: 'Ada Lovelace',
      initials: 'AL',
      created: '2024-05-01T10:00:00.000',
      status: 'resolved',
      text: 'First\nline two',
      xEmu: 1270000,
      yEmu: 635000,
      reactions: [{ emoji: '👍', count: 2 }],
      task: {
        assignedTo: ['{AUTH-2}', '{AUTH-1}'],
        title: 'Review',
        completePercent: 50,
        startDate: '2024-05-01',
        dueDate: '2024-06-01',
      },
    });
    expect(comments[0]?.replies[0]).toMatchObject({
      author: 'Grace Hopper',
      status: 'closed',
      text: 'Agreed',
      reactions: [{ emoji: '🎉', count: 1 }],
    });
    expect(comments[0]?.replies[1]).toMatchObject({ status: 'active', text: 'Anon' });
    expect(comments[0]?.replies[1]?.author).toBeUndefined();

    const percent = parsePmlModernComments(
      readArchive(
        zip({
          'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
          'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/c.xml"/></Relationships>`,
          'ppt/comments/c.xml': `<p188:cmLst xmlns:p188="${P188}"><p188:cm id="{C}" authorId="{A}" created="2024-01-01T00:00:00Z" complete="100000"><p188:txBody><a:p xmlns:a="${A}"><a:r><a:t>Pct</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>`,
        }),
      ),
      'ppt/slides/slide1.xml',
    );
    expect(percent[0]?.status).toBe('active');
    expect(percent[0]?.task).toEqual({ assignedTo: [], completePercent: 100 });
  });

  it('ignores legacy p:cmLst and fills slide.comments from p188 only when legacy comments are absent', () => {
    const legacyXml = `<?xml version="1.0"?><p:cmLst xmlns:p="${P}"><p:cm authorId="0" dt="2024-01-01T00:00:00.000" idx="1"><p:pos x="80" y="160"/><p:text>Legacy note</p:text></p:cm></p:cmLst>`;
    const legacyAuthors = `<?xml version="1.0"?><p:cmAuthorLst xmlns:p="${P}"><p:cmAuthor id="0" name="Old Author" initials="OA" lastIdx="1" clrIdx="0"/></p:cmAuthorLst>`;
    const legacyArchive = readArchive(
      zip({
        'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId8" Type="${R}/comments" Target="../comments/comment1.xml"/></Relationships>`,
        'ppt/comments/comment1.xml': legacyXml,
        'ppt/commentAuthors.xml': legacyAuthors,
        'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId8" Type="${R}/commentAuthors" Target="commentAuthors.xml"/></Relationships>`,
      }),
    );
    expect(parsePmlModernComments(legacyArchive, 'ppt/slides/slide1.xml')).toEqual([]);

    const legacyOnly = parsePptx(
      slidePackage(`<Relationship Id="rId8" Type="${R}/comments" Target="../comments/comment1.xml"/>`, {
        'ppt/comments/comment1.xml': legacyXml,
        'ppt/commentAuthors.xml': legacyAuthors,
      }),
    ) as PresentationIR;
    expect(legacyOnly.slides[0]?.comments).toHaveLength(1);
    expect(legacyOnly.slides[0]?.comments?.[0]).toMatchObject({ author: 'Old Author', text: 'Legacy note', xPt: 10, yPt: 20 });

    const modernOnly = parsePptx(
      slidePackage(
        `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment1.xml"/>`,
        { 'ppt/comments/modernComment1.xml': MODERN_COMMENTS, 'ppt/authors.xml': MODERN_AUTHORS },
      ),
    ) as PresentationIR;
    expect(modernOnly.slides[0]?.comments?.map((c) => c.text)).toEqual(['First\nline two', 'Agreed', 'Anon']);
    expect(modernOnly.slides[0]?.comments?.[0]).toMatchObject({ author: 'Ada Lovelace', xPt: 100, yPt: 50 });

    const both = parsePptx(
      slidePackage(
        `<Relationship Id="rId8" Type="${R}/comments" Target="../comments/comment1.xml"/>` +
          `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment1.xml"/>`,
        {
          'ppt/comments/comment1.xml': legacyXml,
          'ppt/commentAuthors.xml': legacyAuthors,
          'ppt/comments/modernComment1.xml': MODERN_COMMENTS,
          'ppt/authors.xml': MODERN_AUTHORS,
        },
      ),
    ) as PresentationIR;
    expect(both.slides[0]?.comments?.map((c) => c.text)).toEqual(['First\nline two', 'Agreed', 'Anon']);

    const viaCommentRel = parsePptx(
      slidePackage(
        `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/powerpoint/2018/8/relationships/commentRel" Target="../comments/modernComment1.xml"/>`,
        { 'ppt/comments/modernComment1.xml': MODERN_COMMENTS, 'ppt/authors.xml': MODERN_AUTHORS },
        `<p:extLst><p:ext uri="{6950BFC3-D8DA-4A85-94F7-54DA5524770B}"><p188:commentRel r:id="rId9"/></p:ext></p:extLst>`,
      ),
    ) as PresentationIR;
    expect(viaCommentRel.slides[0]?.comments?.map((c) => c.text)).toEqual(['First\nline two', 'Agreed', 'Anon']);
    expect(viaCommentRel.slides[0]?.comments?.[0]?.author).toBe('Ada Lovelace');
    expect(viaCommentRel.diagnostics.filter((d) => d.severity === 'info')).toEqual([]);

    const clean = parsePptx(slidePackage('', {})) as PresentationIR;
    expect(clean.slides[0]?.comments).toBeUndefined();
    expect(clean.diagnostics.filter((d) => d.severity === 'info')).toEqual([]);
  });

  it('parses section, slide, and summary zoom plus comment relationships and revision tracks', () => {
    const taskNames = parseXml(
      `<p:sld xmlns:p="${P}" xmlns:p16="http://schemas.microsoft.com/office/powerpoint/2016/10/main" xmlns:p188="${P188}" xmlns:r="${R}" xmlns:p173="http://schemas.microsoft.com/office/powerpoint/2017/3/main" xmlns:p15="http://schemas.microsoft.com/office/powerpoint/2015/10/main">
        <p16:sectionZoom><p16:sectionZoomObj sectionId="{SEC-1}" id="{Z1}"/></p16:sectionZoom>
        <p16:slideZoom><p16:slideZoomObj sldId="256" cId="9" id="{Z2}"/></p16:slideZoom>
        <p16:summaryZoom><p16:fixedLayout/><p16:summaryZoomObj sectionId="{SEC-2}" title="Intro" id="{TILE}"/></p16:summaryZoom>
        <p188:commentRelationship r:id="rId4"/>
        <p173:tracksInfo displayLoc="slide"><p173:trackLst><p173:track id="{T1}" label="English" lang="en-US" r:embed="rId7"/></p173:trackLst></p173:tracksInfo>
        <p15:revLst><p15:client id="c1" v="4" vWet="2" dt="2024-08-01T00:00:00Z"/></p15:revLst>
      </p:sld>`,
      'slide.xml',
    );
    const modern = parsePmlZoomAndTracks(taskNames);
    expect(modern.sectionZooms).toEqual([{ sectionId: '{SEC-1}', id: '{Z1}' }]);
    expect(modern.slideZooms).toEqual([{ slideId: '256', creationId: '9', id: '{Z2}' }]);
    expect(modern.summaryZooms).toEqual([{ layout: 'fixed', tiles: [{ sectionId: '{SEC-2}', title: 'Intro', id: '{TILE}' }] }]);
    expect(modern.commentRelationships).toEqual([{ relId: 'rId4' }]);
    expect(modern.revisionTracks).toEqual([
      { kind: 'caption', id: '{T1}', label: 'English', lang: 'en-US', displayLoc: 'slide', embedId: 'rId7' },
      { kind: 'revision', id: 'c1', revision: '4', wetRevision: '2', date: '2024-08-01T00:00:00Z' },
    ]);

    const specNames = parsePmlZoomAndTracks(
      parseXml(
        `<p:sld xmlns:p="${P}" xmlns:r="${R}">
          <sectionZm sectionId="{S}"><zmPr id="{G}"/></sectionZm>
          <sldZm sldId="3" cId="8"/>
          <summaryZm><gridLayout/><summaryZmObj sectionId="{S2}" title="End"/></summaryZm>
          <commentRel r:id="rId9"/>
        </p:sld>`,
        'slide.xml',
      ),
    );
    expect(specNames.sectionZooms).toEqual([{ sectionId: '{S}', id: '{G}' }]);
    expect(specNames.slideZooms).toEqual([{ slideId: '3', creationId: '8' }]);
    expect(specNames.summaryZooms[0]?.layout).toBe('grid');
    expect(specNames.summaryZooms[0]?.tiles).toEqual([{ sectionId: '{S2}', title: 'End' }]);
    expect(specNames.commentRelationships).toEqual([{ relId: 'rId9' }]);
  });

  it('parses chart style slots, color-style methods, and c15 extensions', () => {
    const style = `<?xml version="1.0"?>
<root xmlns:cs="${CS}" xmlns:a="${A}" xmlns:c="${C}" xmlns:c15="${C15}">
  <cs:chartStyle id="3">
    <cs:axisTitle lineWidthScale="1.5"><cs:lnRef idx="1"/></cs:axisTitle>
    <cs:dataPoint><cs:fillRef idx="2"/><cs:fontRef idx="minor"/></cs:dataPoint>
    <cs:gridlineMajor><cs:lnRef idx="0"/></cs:gridlineMajor>
    <cs:legend><cs:fillRef idx="0"/></cs:legend>
    <cs:plotArea mods="allowNoFill"><cs:effectRef idx="1"/></cs:plotArea>
  </cs:chartStyle>
  <c15:datalabelsRange>
    <c15:f>Sheet1!$A$1:$A$2</c15:f>
    <c15:dlblRangeCache>
      <c:pt idx="0"><c:v>Alpha</c:v></c:pt>
      <c:pt idx="1"><c:v>Beta</c:v></c:pt>
    </c15:dlblRangeCache>
  </c15:datalabelsRange>
  <c15:filteredSeriesTitle><c:tx><c:v>Hidden series</c:v></c:tx></c15:filteredSeriesTitle>
  <c15:showLeaderLines val="1"/>
</root>`;
    const color = `<?xml version="1.0"?><cs:colorStyle xmlns:cs="${CS}" xmlns:a="${A}" meth="withinLinear" id="10"><a:schemeClr val="accent1"/><a:srgbClr val="FF6600"/></cs:colorStyle>`;
    const parsed = parseChartStyleAndColorStyle(style, color);
    expect(parsed.styleId).toBe(3);
    expect(parsed.entries.axisTitle).toEqual({ lnRef: '1', lineWidthScale: 1.5 });
    expect(parsed.entries.dataPoint).toEqual({ fillRef: '2', fontRef: 'minor' });
    expect(parsed.entries.gridlineMajor).toEqual({ lnRef: '0' });
    expect(parsed.entries.legend).toEqual({ fillRef: '0' });
    expect(parsed.entries.plotArea).toEqual({ effectRef: '1', mods: 'allowNoFill' });
    expect(parsed.method).toBe('withinLinear');
    expect(parsed.colorStyleId).toBe(10);
    expect(parsed.colors).toEqual([
      { kind: 'scheme', value: 'accent1' },
      { kind: 'srgb', value: 'FF6600' },
    ]);
    expect(parsed.extensions).toEqual({
      datalabelsRanges: [{ formula: 'Sheet1!$A$1:$A$2', cacheValues: ['Alpha', 'Beta'] }],
      filteredSeriesTitles: ['Hidden series'],
      showLeaderLines: true,
    });

    const across = parseChartStyleAndColorStyle(
      undefined,
      `<cs:colorStyle xmlns:cs="${CS}" meth="acrossLinear"/>`,
    );
    expect(across.method).toBe('acrossLinear');
    expect(parseChartStyleAndColorStyle(undefined, `<cs:colorStyle xmlns:cs="${CS}" meth="fancy"/>`).method).toBe('cycle');
    expect(parseChartStyleAndColorStyle('<cs:chartStyle').entries).toEqual({});
    const leadersOff = parseChartStyleAndColorStyle(`<c15:showLeaderLines xmlns:c15="${C15}" val="0"/>`);
    expect(leadersOff.extensions.showLeaderLines).toBe(false);
    expect(parseChartStyleAndColorStyle().method).toBeUndefined();
  });
});
