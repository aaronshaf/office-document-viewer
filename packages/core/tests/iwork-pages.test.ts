import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DocumentParseError } from '../src/errors.js';
import { parsePages } from '../src/formats/iwork/pages.js';
import { IWORK_MESSAGE_TYPES } from '../src/formats/iwork/tsd.js';
import { collectIRViolations } from '../src/ir/validate.js';
import type { BlockNode, FlowDocumentIR, InlineNode } from '../src/ir/types.js';

function encodeVarint(val: bigint | number): number[] {
  let n = typeof val === 'bigint' ? val : BigInt(val >>> 0);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function fVarint(fieldNumber: number, val: bigint | number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(val)];
}

function fFloat(fieldNumber: number, val: number): number[] {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setFloat32(0, val, true);
  return [...encodeVarint((fieldNumber << 3) | 5), ...buf];
}

function fBytes(fieldNumber: number, data: Uint8Array | number[]): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(data.length), ...data];
}

function fString(fieldNumber: number, text: string): number[] {
  return fBytes(fieldNumber, strToU8(text));
}

function fRef(fieldNumber: number, id: number): number[] {
  return fBytes(fieldNumber, fVarint(1, id));
}

function concatBytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function encodeSnappyLiteralBlock(payload: Uint8Array): Uint8Array {
  const header = encodeVarint(payload.length);
  if (payload.length === 0) return new Uint8Array(header);
  const lenMinusOne = payload.length - 1;
  if (lenMinusOne < 60) {
    return concatBytes(header, [(lenMinusOne << 2) | 0], payload);
  }
  const extra: number[] = [];
  let rem = lenMinusOne;
  while (rem > 0) {
    extra.push(rem & 0xff);
    rem >>>= 8;
  }
  return concatBytes(header, [((59 + extra.length) << 2) | 0], extra, payload);
}

function encodeIwaArchiveFrame(
  identifier: number,
  messages: readonly { type: number; bytes: Uint8Array }[],
): Uint8Array {
  const messageInfoBytes: number[] = [];
  const payloadParts: Uint8Array[] = [];
  for (const msg of messages) {
    const mi = [...fVarint(1, msg.type), ...fVarint(2, 1), ...fVarint(3, msg.bytes.length)];
    messageInfoBytes.push(...fBytes(2, mi));
    payloadParts.push(msg.bytes);
  }
  const archiveInfo = new Uint8Array([...fVarint(1, identifier), ...messageInfoBytes]);
  return concatBytes(encodeVarint(archiveInfo.length), archiveInfo, ...payloadParts);
}

function wrapIwaSnappyChunk(uncompressed: Uint8Array): Uint8Array {
  const block = encodeSnappyLiteralBlock(uncompressed);
  const len = block.length;
  return concatBytes([0x00, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff], block);
}

function attrTable(entries: readonly { index: number; ref?: number }[]): number[] {
  const parts: number[] = [];
  for (const e of entries) {
    const inner = [...fVarint(1, e.index), ...(e.ref !== undefined ? fRef(2, e.ref) : [])];
    parts.push(...fBytes(1, inner));
  }
  return parts;
}

const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function tspColor(r: number, g: number, b: number): number[] {
  return [...fVarint(1, 1), ...fFloat(3, r), ...fFloat(4, g), ...fFloat(5, b), ...fFloat(6, 1)];
}

function paraStyle(name: string, opts: { bold?: boolean; size: number; font?: string }): Uint8Array {
  const char = [
    ...fVarint(1, opts.bold ? 1 : 0),
    ...fFloat(3, opts.size),
    ...fString(5, opts.font ?? 'Helvetica'),
  ];
  return new Uint8Array([...fBytes(1, fString(1, name)), ...fBytes(11, char)]);
}

function charStyle(name: string, props: number[]): Uint8Array {
  return new Uint8Array([...fBytes(1, fString(1, name)), ...fBytes(11, props)]);
}

function walkInlines(nodes: readonly InlineNode[], fn: (n: InlineNode) => void): void {
  for (const n of nodes) {
    fn(n);
    if (n.kind === 'hyperlink') walkInlines(n.children, fn);
  }
}

function walkBlocks(blocks: readonly BlockNode[], fn: (b: BlockNode) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) walkBlocks(cell.blocks, fn);
    }
  }
}

function stats(doc: FlowDocumentIR): {
  paragraphs: number;
  headings: number;
  tables: number;
  images: number;
  links: number;
  text: string;
} {
  let paragraphs = 0;
  let headings = 0;
  let tables = 0;
  let images = 0;
  let links = 0;
  const texts: string[] = [];
  const allBlocks: BlockNode[] = [];
  for (const s of doc.sections) {
    allBlocks.push(...s.blocks);
    if (s.header?.defaultBlocks) allBlocks.push(...s.header.defaultBlocks);
    if (s.footer?.defaultBlocks) allBlocks.push(...s.footer.defaultBlocks);
  }
  for (const note of Object.values(doc.footnotes)) allBlocks.push(...note.blocks);
  walkBlocks(allBlocks, (b) => {
    if (b.kind === 'paragraph') {
      paragraphs += 1;
      if (b.headingLevel !== undefined) headings += 1;
      walkInlines(b.children, (n) => {
        if (n.kind === 'text') texts.push(n.text);
        if (n.kind === 'image') images += 1;
        if (n.kind === 'hyperlink') links += 1;
      });
    } else if (b.kind === 'table') {
      tables += 1;
    }
  });
  return { paragraphs, headings, tables, images, links, text: texts.join(' ') };
}

function buildModernPagesZip(): Uint8Array {
  // Indices into the storage UTF-16 string:
  // 0  "Document Title"
  // 14 "\n"
  // 15 "Hello "
  // 21 "bold"
  // 25 " "
  // 26 "italic"
  // 32 " "
  // 33 "red"
  // 36 ". Visit "
  // 44 "Example"
  // 51 " here."
  // 57 "\n"
  // 58 "\uFFFC"
  // 59 "\n"
  // 60 "\uFFFC"
  const text = 'Document Title\nHello bold italic red. Visit Example here.\n\uFFFC\n\uFFFC';

  // Empirically Pages stores named paragraph styles as type 2022.
  const titleStyle2022 = encodeIwaArchiveFrame(20, [
    { type: 2022, bytes: paraStyle('Title', { bold: true, size: 28 }) },
  ]);
  const bodyStyle = encodeIwaArchiveFrame(21, [{ type: 2022, bytes: paraStyle('Body', { size: 12 }) }]);
  const boldStyle = encodeIwaArchiveFrame(30, [
    { type: 2021, bytes: charStyle('Strong', fVarint(1, 1)) },
  ]);
  const italicStyle = encodeIwaArchiveFrame(31, [
    { type: 2021, bytes: charStyle('Emphasis', fVarint(2, 1)) },
  ]);
  const colorStyle = encodeIwaArchiveFrame(32, [
    { type: 2021, bytes: charStyle('Accent', fBytes(7, tspColor(0.8, 0.1, 0.1))) },
  ]);
  const link = encodeIwaArchiveFrame(40, [
    { type: 2032, bytes: new Uint8Array(fString(2, 'https://example.com/page')) },
  ]);
  const image = encodeIwaArchiveFrame(51, [
    {
      type: IWORK_MESSAGE_TYPES.TSD_IMAGE,
      bytes: new Uint8Array([
        ...fBytes(1, fBytes(1, [...fBytes(1, [...fFloat(1, 0), ...fFloat(2, 0)]), ...fBytes(2, [...fFloat(1, 120), ...fFloat(2, 80)])])),
        ...fRef(11, 7),
      ]),
    },
  ]);
  const imageAtt = encodeIwaArchiveFrame(50, [
    { type: 2003, bytes: new Uint8Array(fRef(1, 51)) },
  ]);

  const strList = encodeIwaArchiveFrame(202, [
    {
      type: IWORK_MESSAGE_TYPES.TST_TABLE_DATA_LIST,
      bytes: new Uint8Array([
        ...fVarint(1, 1),
        ...fBytes(3, [...fVarint(1, 1), ...fVarint(2, 1), ...fString(3, 'Station')]),
        ...fBytes(3, [...fVarint(1, 2), ...fVarint(2, 1), ...fString(3, 'Alpha')]),
      ]),
    },
  ]);
  const c0 = new Uint8Array(16);
  c0[0] = 5;
  c0[1] = 3;
  new DataView(c0.buffer).setUint32(8, 0x0008, true);
  new DataView(c0.buffer).setUint32(12, 1, true);
  const c1 = new Uint8Array(16);
  c1[0] = 5;
  c1[1] = 3;
  new DataView(c1.buffer).setUint32(8, 0x0008, true);
  new DataView(c1.buffer).setUint32(12, 2, true);
  const rowBuf = concatBytes(c0, c1);
  const rowOffs = new Uint8Array(4);
  new DataView(rowOffs.buffer).setUint16(0, 0, true);
  new DataView(rowOffs.buffer).setUint16(2, 16, true);
  const tile = encodeIwaArchiveFrame(204, [
    {
      type: IWORK_MESSAGE_TYPES.TST_TILE,
      bytes: new Uint8Array([
        ...fVarint(4, 1),
        ...fBytes(5, [
          ...fVarint(1, 0),
          ...fVarint(2, 2),
          ...fBytes(6, rowBuf),
          ...fBytes(7, rowOffs),
        ]),
      ]),
    },
  ]);
  const tableModel = encodeIwaArchiveFrame(61, [
    {
      type: IWORK_MESSAGE_TYPES.TST_TABLE_MODEL,
      bytes: new Uint8Array([
        ...fString(8, 'Stations'),
        ...fVarint(6, 1),
        ...fVarint(7, 2),
        ...fBytes(4, [
          ...fBytes(3, [...fBytes(1, [...fVarint(1, 0), ...fRef(2, 204)]), ...fVarint(2, 256)]),
          ...fRef(4, 202),
        ]),
      ]),
    },
  ]);
  const tableInfo = encodeIwaArchiveFrame(60, [
    { type: IWORK_MESSAGE_TYPES.TST_TABLE_INFO, bytes: new Uint8Array(fRef(2, 61)) },
  ]);
  const tableAtt = encodeIwaArchiveFrame(52, [
    { type: 2003, bytes: new Uint8Array(fRef(1, 60)) },
  ]);

  const storage = encodeIwaArchiveFrame(10, [
    {
      type: IWORK_MESSAGE_TYPES.TSWP_STORAGE,
      bytes: new Uint8Array([
        ...fVarint(1, 0),
        ...fString(3, text),
        ...fBytes(5, attrTable([{ index: 0, ref: 20 }, { index: 15, ref: 21 }])),
        ...fBytes(
          8,
          attrTable([
            { index: 0 },
            { index: 21, ref: 30 },
            { index: 25 },
            { index: 26, ref: 31 },
            { index: 32 },
            { index: 33, ref: 32 },
            { index: 36 },
          ]),
        ),
        ...fBytes(9, attrTable([{ index: 58, ref: 50 }, { index: 60, ref: 52 }])),
        ...fBytes(11, attrTable([{ index: 44, ref: 40 }, { index: 51 }])),
      ]),
    },
  ]);

  const doc = encodeIwaArchiveFrame(1, [
    {
      type: IWORK_MESSAGE_TYPES.TP_DOCUMENT,
      bytes: new Uint8Array([
        ...fRef(4, 10),
        ...fFloat(30, 612),
        ...fFloat(31, 792),
        ...fFloat(32, 72),
        ...fFloat(33, 72),
        ...fFloat(34, 72),
        ...fFloat(35, 72),
      ]),
    },
  ]);
  const meta = encodeIwaArchiveFrame(2, [
    {
      type: IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA,
      bytes: new Uint8Array(fBytes(4, [...fVarint(1, 7), ...fString(4, 'photo.png')])),
    },
  ]);

  const iwa = wrapIwaSnappyChunk(
    concatBytes(
      doc,
      titleStyle2022,
      bodyStyle,
      boldStyle,
      italicStyle,
      colorStyle,
      link,
      image,
      imageAtt,
      strList,
      tile,
      tableModel,
      tableInfo,
      tableAtt,
      storage,
    ),
  );
  const metaIwa = wrapIwaSnappyChunk(meta);
  return zipSync({
    'Index/Document.iwa': iwa,
    'Index/Metadata.iwa': metaIwa,
    'Data/photo.png': MINIMAL_PNG,
  });
}

const LEGACY_XML = `<?xml version="1.0"?>
<sl:document xmlns:sfa="http://developer.apple.com/namespaces/sfa" xmlns:sf="http://developer.apple.com/namespaces/sf" xmlns:sl="http://developer.apple.com/namespaces/sl">
  <sl:page-size sl:w="612" sl:h="792"/>
  <sf:page-margins sf:top="72" sf:left="72" sf:bottom="72" sf:right="72"/>
  <sf:stylesheet sfa:ID="SFSStylesheet-0">
    <sf:paragraphstyle sf:name="Title" sf:ident="paragraph-style-title" sfa:ID="SFWPParagraphStyle-title">
      <sf:property-map>
        <sf:fontName><sf:string sfa:string="Helvetica"/></sf:fontName>
        <sf:fontSize><sf:number sfa:number="28" sfa:type="f"/></sf:fontSize>
        <sf:bold><sf:number sfa:number="1" sfa:type="c"/></sf:bold>
      </sf:property-map>
    </sf:paragraphstyle>
    <sf:paragraphstyle sf:name="Body" sf:ident="paragraph-style-body" sf:parent-ident="paragraph-style-title" sfa:ID="SFWPParagraphStyle-body">
      <sf:property-map>
        <sf:fontSize><sf:number sfa:number="12" sfa:type="f"/></sf:fontSize>
        <sf:bold><sf:number sfa:number="0" sfa:type="c"/></sf:bold>
      </sf:property-map>
    </sf:paragraphstyle>
    <sf:characterstyle sf:name="Emphasis" sf:ident="character-style-em" sfa:ID="SFWPCharacterStyle-em">
      <sf:property-map>
        <sf:italic><sf:number sfa:number="1" sfa:type="c"/></sf:italic>
      </sf:property-map>
    </sf:characterstyle>
  </sf:stylesheet>
  <sf:text-storage>
    <sf:text-body>
      <sf:p sf:style="paragraph-style-title">Legacy Title</sf:p>
      <sf:p sf:style="paragraph-style-body">Hello <sf:span sf:style="character-style-em">italic</sf:span> and <sf:link href="https://example.com">a link</sf:link>.</sf:p>
      <sf:p sf:style="paragraph-style-body">See note<sf:footnote-mark sf:mark="1"/></sf:p>
      <sf:footnote sf:autonumber="1"><sf:p>Footnote body text</sf:p></sf:footnote>
      <sf:annotation sfa:ID="ann-1" sf:target="c1"><sf:p>A comment about the doc</sf:p></sf:annotation>
      <sf:attachment sf:kind="tabular-attachment">
        <sf:tabular-info>
          <sf:grid sf:numcols="2" sf:numrows="2">
            <sf:t><sf:ct sfa:s="A1"/></sf:t>
            <sf:t><sf:ct sfa:s="B1"/></sf:t>
            <sf:t><sf:ct sfa:s="A2"/></sf:t>
            <sf:t><sf:ct sfa:s="B2"/></sf:t>
          </sf:grid>
        </sf:tabular-info>
      </sf:attachment>
    </sf:text-body>
  </sf:text-storage>
</sl:document>
`;

describe('synthetic modern IWA Pages', () => {
  it('parses paragraphs, styled runs, hyperlink, heading, image, and table with 0 IR violations', () => {
    const doc = parsePages(buildModernPagesZip(), { strict: true });
    expect(doc.kind).toBe('flow');
    expect(doc.format).toBe('pages');
    expect(collectIRViolations(doc)).toEqual([]);
    const s = stats(doc);
    expect(s.text).toContain('Document Title');
    expect(s.text).toContain('Hello');
    expect(s.text).toContain('bold');
    expect(s.text).toContain('italic');
    expect(s.text).toContain('Example');
    expect(s.headings).toBeGreaterThanOrEqual(1);
    expect(s.links).toBeGreaterThanOrEqual(1);
    expect(s.images).toBeGreaterThanOrEqual(1);
    expect(s.tables).toBeGreaterThanOrEqual(1);
    expect(Object.keys(doc.assets).length).toBeGreaterThanOrEqual(1);

    const title = doc.sections[0]?.blocks.find((b) => b.kind === 'paragraph' && b.headingLevel === 1);
    expect(title).toBeDefined();
    const bodyPara = doc.sections[0]?.blocks.find(
      (b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text.includes('Hello')),
    );
    expect(bodyPara?.kind).toBe('paragraph');
    if (bodyPara?.kind === 'paragraph') {
      const runs = bodyPara.children.filter((c) => c.kind === 'text');
      expect(runs.some((r) => r.kind === 'text' && r.style.bold === true && r.text.includes('bold'))).toBe(true);
      expect(runs.some((r) => r.kind === 'text' && r.style.italic === true && r.text.includes('italic'))).toBe(true);
      expect(runs.some((r) => r.kind === 'text' && r.style.color !== undefined && r.text.includes('red'))).toBe(true);
      const link = bodyPara.children.find((c) => c.kind === 'hyperlink');
      expect(link?.kind).toBe('hyperlink');
      if (link?.kind === 'hyperlink') expect(link.href).toBe('https://example.com/page');
    }
    expect(s.text).not.toMatch(/[\u0000-\u001F\uFFFC\u2028]/);
  });
});

describe('synthetic legacy iWork 09 XML Pages', () => {
  it('resolves sfa:ID / sfa:IDREF styles, footnotes, comments, links, and tables', () => {
    const bytes = zipSync({ 'index.xml': strToU8(LEGACY_XML) });
    const doc = parsePages(bytes, { strict: true });
    expect(doc.format).toBe('pages');
    expect(collectIRViolations(doc)).toEqual([]);
    const s = stats(doc);
    expect(s.text).toContain('Legacy Title');
    expect(s.text).toContain('italic');
    expect(s.headings).toBeGreaterThanOrEqual(1);
    expect(s.links).toBeGreaterThanOrEqual(1);
    expect(s.tables).toBeGreaterThanOrEqual(1);
    expect(Object.keys(doc.footnotes).length).toBeGreaterThanOrEqual(1);
    expect(doc.comments).toBeDefined();
    expect(Object.values(doc.comments ?? {}).some((c) => c.text.includes('comment'))).toBe(true);
    const italicRun = doc.sections[0]?.blocks
      .filter((b) => b.kind === 'paragraph')
      .flatMap((b) => (b.kind === 'paragraph' ? b.children : []))
      .find((n) => n.kind === 'text' && n.text === 'italic');
    expect(italicRun?.kind).toBe('text');
    if (italicRun?.kind === 'text') expect(italicRun.style.italic).toBe(true);
  });

  it('gunzips a gzip-wrapped index.xml', () => {
    const bytes = zipSync({ 'index.xml': gzipSync(strToU8(LEGACY_XML)) });
    const doc = parsePages(bytes, { strict: true });
    expect(stats(doc).text).toContain('Legacy Title');
    expect(collectIRViolations(doc)).toEqual([]);
  });

  it('rejects ENCRYPTED_DOCUMENT for sf:encrypted legacy packages', () => {
    const bytes = zipSync({
      'index.xml': strToU8('<sl:document xmlns:sf="http://developer.apple.com/namespaces/sf"><sf:encrypted/></sl:document>'),
    });
    expect(() => parsePages(bytes)).toThrow(DocumentParseError);
    try {
      parsePages(bytes);
    } catch (error) {
      expect(error).toBeInstanceOf(DocumentParseError);
      expect((error as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }
  });

  it('rejects ENCRYPTED_DOCUMENT for identifier-only modern packages', () => {
    const bytes = zipSync({ 'Metadata/DocumentIdentifier': strToU8('secret') });
    expect(() => parsePages(bytes)).toThrow(DocumentParseError);
    try {
      parsePages(bytes);
    } catch (error) {
      expect((error as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }
  });
});

const CACHE_DIR = path.resolve(import.meta.dirname, '../../../tools/validation/.cache/iwork-candidates');
const TIKA_DIR = '/home/shaf/code/office-format-facts/spec-cache/iwork-samples/apache__tika';

const REAL_PAGES = [
  path.join(CACHE_DIR, 'pages-hamsci-methodology.pages'),
  path.join(CACHE_DIR, 'pages-rdm-elixir-tools.pages'),
  path.join(CACHE_DIR, 'pages-rdm-data-journey.pages'),
  path.join(CACHE_DIR, 'pages-esatt-ethics.pages'),
  path.join(CACHE_DIR, 'pages-myh3-validation.pages'),
  path.join(TIKA_DIR, 'testPages.pages'),
  path.join(TIKA_DIR, 'testPages2013.pages'),
];

const presentReal = REAL_PAGES.filter((p) => fs.existsSync(p));

describe.skipIf(presentReal.length === 0)('real cached .pages corpus', () => {
  it('parses every present .pages file with 0 IR violations and readable content', () => {
    const reports: Record<string, ReturnType<typeof stats>> = {};
    for (const file of presentReal) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(file)));
      const violations = collectIRViolations(doc);
      expect(violations, file).toEqual([]);
      expect(doc.format).toBe('pages');
      expect(doc.kind).toBe('flow');
      const s = stats(doc);
      expect(s.paragraphs + s.tables, file).toBeGreaterThan(0);
      reports[path.basename(file)] = s;
    }

    const hamsci = path.join(CACHE_DIR, 'pages-hamsci-methodology.pages');
    if (fs.existsSync(hamsci)) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(hamsci)));
      const s = stats(doc);
      expect(s.text).toMatch(/PSK Reporter|MSQP|Scoring/i);
      expect(s.images).toBeGreaterThanOrEqual(1);
    }

    const elixir = path.join(CACHE_DIR, 'pages-rdm-elixir-tools.pages');
    if (fs.existsSync(elixir)) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(elixir)));
      const s = stats(doc);
      expect(s.links).toBeGreaterThanOrEqual(1);
      expect(s.headings).toBeGreaterThanOrEqual(1);
      expect(s.text).toMatch(/ELIXIR|RDM/i);
    }

    const journey = path.join(CACHE_DIR, 'pages-rdm-data-journey.pages');
    if (fs.existsSync(journey)) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(journey)));
      const s = stats(doc);
      expect(s.tables).toBeGreaterThanOrEqual(1);
      const table = doc.sections[0]?.blocks.find((b) => b.kind === 'table');
      expect(table?.kind).toBe('table');
      if (table?.kind === 'table') {
        const cellText = table.rows.flatMap((r) => r.cells.flatMap((c) => c.blocks)).
          filter((b) => b.kind === 'paragraph')
          .map((b) => (b.kind === 'paragraph' ? b.children.map((n) => (n.kind === 'text' ? n.text : '')).join('') : ''))
          .join('\n');
        expect(cellText).toMatch(/Creation \/ Collection/);
        expect(cellText).toMatch(/First storage/);
        expect(cellText).toMatch(/Working with it/);
        expect(cellText).toMatch(/Collaboration/);
        expect(cellText).toMatch(/1\. Creation|2\. First|3\. Working|4\. Collaboration|5\.|6\./);
        const stationHits = (cellText.match(/\d\.\s/g) ?? []).length;
        expect(stationHits).toBeGreaterThanOrEqual(6);
      }
    }

    const testPages = path.join(TIKA_DIR, 'testPages.pages');
    if (fs.existsSync(testPages)) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(testPages)));
      expect(collectIRViolations(doc)).toEqual([]);
      expect(stats(doc).text.length).toBeGreaterThan(20);
    }

    const test2013 = path.join(TIKA_DIR, 'testPages2013.pages');
    if (fs.existsSync(test2013)) {
      const doc = parsePages(new Uint8Array(fs.readFileSync(test2013)));
      expect(collectIRViolations(doc)).toEqual([]);
      expect(stats(doc).text).toMatch(/Sample pages document|plain text to parse/i);
    }
  });
});
