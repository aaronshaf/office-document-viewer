import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { OLE2_OBJECT_STREAM, parseOle10NativeInfo } from '../src/archive/cfb.js';
import { buildSyntheticCfb } from './helpers/synthetic-cfb.js';
import { parseDocx } from '../src/formats/docx/index.js';
import {
  documentBackgroundEnabled,
  parseDocumentBackground,
} from '../src/formats/docx/sections.js';
import type { FlowDocumentIR, ParagraphBlock } from '../src/ir/types.js';
import { parseXml } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const PNG_1X1 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function buildOle10Native(fileName: string): Uint8Array {
  const enc = new TextEncoder();
  const nameBytes = enc.encode(fileName);
  const buf = new Uint8Array(8 + nameBytes.length + 1);
  buf[4] = 2;
  buf[5] = 0;
  buf[6] = 0;
  buf[7] = 0;
  buf.set(nameBytes, 8);
  return buf;
}

function makeDocx(parts: {
  readonly documentOpen?: string;
  readonly body: string;
  readonly settings?: string;
  readonly extra?: Record<string, Uint8Array>;
  readonly extraRels?: string;
}): Uint8Array {
  const docOpen = parts.documentOpen ?? `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="${W14}">`;
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(`${XML}${docOpen}<w:body>${parts.body}<w:sectPr/></w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="${R}/settings" Target="settings.xml"/>${parts.extraRels ?? ''}</Relationships>`,
    ),
    'word/styles.xml': strToU8(`${XML}<w:styles xmlns:w="${W}"/>`),
    'word/settings.xml': strToU8(`${XML}<w:settings xmlns:w="${W}">${parts.settings ?? ''}</w:settings>`),
  };
  for (const [path, bytes] of Object.entries(parts.extra ?? {})) files[path] = bytes;
  return zipSync(files);
}

function flow(bytes: Uint8Array): FlowDocumentIR {
  return parseDocx(bytes);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph'));
}

describe('Wave scope 20: document background and displayBackgroundShape', () => {
  it('honors w:displayBackgroundShape=false by dropping the page backdrop', () => {
    const doc = flow(
      makeDocx({
        documentOpen: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:background w:color="FFF2CC"/>`,
        body: '<w:p><w:r><w:t>x</w:t></w:r></w:p>',
        settings: '<w:displayBackgroundShape w:val="0"/>',
      }),
    );
    expect(doc.sections[0]?.pageSetup.backgroundColor).toBeUndefined();
  });

  it('parses w:background/w:drawing gradient onto pageSetup', () => {
    const drawing = `<w:background w:color="FFFFFF"><w:drawing>
      <wp:anchor xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:wps="${WPS}" behindDoc="1" layoutInCell="1" locked="1" relativeHeight="0" simplePos="0">
        <wp:extent cx="9144000" cy="6858000"/>
        <a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr>
          <a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill>
        </wps:spPr></wps:wsp></a:graphicData></a:graphic>
      </wp:anchor>
    </w:drawing></w:background>`;
    const doc = flow(
      makeDocx({
        documentOpen: `<w:document xmlns:w="${W}" xmlns:r="${R}">${drawing}`,
        body: '<w:p><w:r><w:t>x</w:t></w:r></w:p>',
      }),
    );
    expect(doc.sections[0]?.pageSetup.backgroundGradient).toMatch(/linear-gradient/i);
  });

  it('documentBackgroundEnabled defaults to true when the setting is absent', () => {
    expect(documentBackgroundEnabled(parseXml(`<w:settings xmlns:w="${W}"/>`, 'settings.xml'))).toBe(true);
    expect(
      documentBackgroundEnabled(parseXml(`<w:settings xmlns:w="${W}"><w:displayBackgroundShape w:val="0"/></w:settings>`, 's.xml')),
    ).toBe(false);
  });
});

describe('Wave scope 24: OLE package inspection on parse path', () => {
  it('unwraps Ole10Native embedded file names from CFB packages', () => {
    const ole10 = buildOle10Native('budget.xlsx');
    expect(parseOle10NativeInfo(ole10)?.embeddedFileName).toBe('budget.xlsx');
  });

  it('records OLE package metadata when w:object references embeddings/oleObject.bin', () => {
    const ole10 = buildOle10Native('notes.txt');
    const cfb = buildSyntheticCfb({
      version: 3,
      entries: [{ name: '\u0001Ole10Native', objectType: OLE2_OBJECT_STREAM, data: ole10 }],
    });
    const oleObject = `<w:p><w:r><w:object>
      <v:shape xmlns:v="urn:schemas-microsoft-com:vml" style="width:40pt;height:40pt"><v:imagedata r:id="rIdImg"/></v:shape>
      <o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="Package" r:id="rIdOle"/>
    </w:object></w:r></w:p>`;
    const doc = flow(
      makeDocx({
        body: oleObject,
        extra: {
          'word/embeddings/oleObject1.bin': cfb,
          'word/media/icon.png': PNG_1X1,
        },
        extraRels: `<Relationship Id="rIdImg" Type="${R}/image" Target="media/icon.png"/>
          <Relationship Id="rIdOle" Type="${R}/oleObject" Target="embeddings/oleObject1.bin"/>`,
      }),
    );
    const image = paragraphs(doc)
      .flatMap((p) => p.children)
      .find((c) => c.kind === 'image');
    expect(image).toMatchObject({ kind: 'image' });
    expect((image as { alt?: string }).alt).toContain('notes.txt');
  });
});

describe('Wave scope 25: w14 paraId validation on paragraphs', () => {
  it('drops invalid w14:paraId values from paragraph ids', () => {
    const doc = flow(
      makeDocx({
        documentOpen: `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="${W14}">`,
        body: `<w:p w14:paraId="00000000"><w:r><w:t>a</w:t></w:r></w:p>
          <w:p w14:paraId="1A2B3C4D"><w:r><w:t>b</w:t></w:r></w:p>`,
      }),
    );
    const ids = paragraphs(doc).map((p) => p.id);
    expect(ids[0]).toBeUndefined();
    expect(ids[1]).toBe('1A2B3C4D');
  });
});