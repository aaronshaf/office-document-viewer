import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
} from '../../src/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const V = 'urn:schemas-microsoft-com:vml';
const ASVG = 'http://schemas.microsoft.com/office/drawing/2016/SVG/main';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const SVG_MINI = strToU8(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red"/></svg>`);

function flatten(blocks: readonly BlockNode[]): BlockNode[] {
  const out: BlockNode[] = [];
  for (const b of blocks) {
    out.push(b);
    if (b.kind === 'table') {
      for (const row of b.rows) {
        for (const cell of row.cells) out.push(...flatten(cell.blocks));
      }
    }
  }
  return out;
}

function allBodyBlocks(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => flatten(s.blocks));
}

function paragraphTexts(blocks: readonly BlockNode[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind !== 'paragraph') continue;
    for (const n of b.children) {
      if (n.kind === 'text') out.push(n.text);
    }
  }
  return out;
}

function headerDefaultTexts(doc: FlowDocumentIR): string[] {
  const blocks = doc.sections[0]?.header?.defaultBlocks ?? [];
  return paragraphTexts(flatten(blocks));
}

function makeDocx(bodyInner: string, extra: Record<string, Uint8Array> = {}, docRelsExtra = ''): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}">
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

describe('DOCX text boxes & drawings', () => {
  it('parses test1.docx header text box with zero warnings', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'test1.docx')));
    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const warnings = doc.diagnostics.filter((d) => d.severity === 'warning');
    expect(warnings.some((w) => w.code === 'UNSUPPORTED_PICT')).toBe(false);
    expect(warnings).toHaveLength(0);

    expect(headerDefaultTexts(doc)).toContain('Document Title');
  });

  it('extracts mc:AlternateContent wps:txbx paragraphs and tables', () => {
    const body = `<w:p>
      <w:r>
        <mc:AlternateContent xmlns:mc="${MC}">
          <mc:Choice Requires="wps">
            <w:drawing>
              <wp:inline xmlns:wp="${WP}">
                <wp:extent cx="1000000" cy="200000"/>
                <wp:docPr id="1" name="tb"/>
                <a:graphic xmlns:a="${A}">
                  <a:graphicData uri="${WPS}">
                    <wps:wsp xmlns:wps="${WPS}">
                      <wps:spPr/><wps:bodyPr/>
                      <wps:txbx>
                        <w:txbxContent>
                          <w:p><w:r><w:t>Inside textbox</w:t></w:r></w:p>
                          <w:tbl>
                            <w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc></w:tr>
                          </w:tbl>
                        </w:txbxContent>
                      </wps:txbx>
                    </wps:wsp>
                  </a:graphicData>
                </a:graphic>
              </wp:inline>
            </w:drawing>
          </mc:Choice>
          <mc:Fallback><w:p><w:r><w:t>fallback</w:t></w:r></w:p></mc:Fallback>
        </mc:AlternateContent>
      </w:r>
    </w:p>`;

    const doc = parseDocument(makeDocx(body)) as FlowDocumentIR;
    const texts = paragraphTexts(allBodyBlocks(doc));
    expect(texts).toContain('Inside textbox');
    expect(texts).toContain('Cell A');
    expect(texts).not.toContain('fallback');
    expect(doc.diagnostics.filter((d) => d.severity === 'warning')).toHaveLength(0);
  });

  it('extracts standalone w:pict v:textbox content without warnings', () => {
    const body = `<w:p><w:r>
      <w:pict>
        <v:rect xmlns:v="${V}" style="width:100pt;height:20pt">
          <v:textbox>
            <w:txbxContent>
              <w:p><w:r><w:t>VML textbox line</w:t></w:r></w:p>
            </w:txbxContent>
          </v:textbox>
        </v:rect>
      </w:pict>
    </w:r></w:p>`;

    const doc = parseDocument(makeDocx(body)) as FlowDocumentIR;
    expect(paragraphTexts(allBodyBlocks(doc))).toContain('VML textbox line');
    expect(doc.diagnostics.some((d) => d.code === 'UNSUPPORTED_PICT')).toBe(false);
  });

  it('prefers asvg:svgBlip for image mime type', () => {
    const drawing = `<w:p><w:r><w:drawing>
      <wp:inline xmlns:wp="${WP}">
        <wp:extent cx="12700" cy="12700"/>
        <wp:docPr id="2" name="pic"/>
        <a:graphic xmlns:a="${A}">
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:blipFill>
                <a:blip r:embed="rIdImgPng">
                  <a:extLst>
                    <a:ext uri="{96DAC541-7B7A-43D1-8F3B-832A26ACFD3C}">
                      <asvg:svgBlip xmlns:asvg="${ASVG}" r:embed="rIdImgSvg"/>
                    </a:ext>
                  </a:extLst>
                </a:blip>
                <a:stretch><a:fillRect/></a:stretch>
              </pic:blipFill>
              <pic:spPr/>
            </pic:pic>
          </a:graphicData>
        </a:graphic>
      </wp:inline>
    </w:drawing></w:r></w:p>`;

    const doc = parseDocument(
      makeDocx(
        drawing,
        {
          'word/media/fallback.png': PNG_1X1,
          'word/media/vector.svg': SVG_MINI,
        },
        `<Relationship Id="rIdImgPng" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fallback.png"/>
<Relationship Id="rIdImgSvg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/vector.svg"/>`,
      ),
    ) as FlowDocumentIR;

    const image = allBodyBlocks(doc)
      .filter((b): b is ParagraphBlock => b.kind === 'paragraph')
      .flatMap((p) => p.children)
      .find((n): n is InlineNode & { kind: 'image' } => n.kind === 'image');
    expect(image).toBeDefined();
    expect(doc.assets[image!.assetId]?.mimeType).toBe('image/svg+xml');
  });
});