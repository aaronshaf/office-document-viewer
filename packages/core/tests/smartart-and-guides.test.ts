import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyAlphaModFix,
  clampAlphaModFixAmt,
  dmlBuiltinGuides,
  evalDmlGuide,
  isSemanticSmartArtPtType,
  parseDocument,
  parseSmartArtDiagram,
  readArchive,
  resolveSmartArtRenderSource,
  type FlowDocumentIR,
  type ImageNode,
  type InlineNode,
  type ParagraphBlock,
} from '../src/index.js';
import { parseSmartArtGraphicFrame, PML_NS } from '../src/formats/pptx/shapes.js';
import { parseXml } from '../src/xml/parser.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');
const conformance = JSON.parse(
  readFileSync(join(repoRoot, 'tools/validation/vendor/office-format-facts/conformance/dml-guides-effects.json'), 'utf8'),
) as {
  cases: Array<{ id: string; input: Record<string, unknown>; expected: Record<string, unknown> }>;
};

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const DSP = 'http://schemas.microsoft.com/office/drawing/2010/diagram';

function flowImages(doc: FlowDocumentIR): ImageNode[] {
  const paragraphs = doc.sections.flatMap((s) => s.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
  return paragraphs
    .flatMap((p) => p.children)
    .filter((n): n is InlineNode & ImageNode => n.kind === 'image');
}

function makeDocx(
  body: string,
  extra: Record<string, Uint8Array> = {},
  extraRels = '',
): Uint8Array {
  const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
  const documentXml = `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:dgm="${DGM}">
    <w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${REL}">${extraRels}</Relationships>`),
    ...extra,
  });
}

describe('dml-guides-effects conformance vectors', () => {
  for (const c of conformance.cases) {
    it(c.id, () => {
      const input = c.input;
      const expected = c.expected;
      if ('guideOp' in input) {
        const value = evalDmlGuide(String(input.guideOp), {
          x: Number(input.x),
          y: Number(input.y),
          z: Number(input.z),
        });
        expect({ value }).toEqual(expected);
        return;
      }
      if ('builtInName' in input) {
        const env = dmlBuiltinGuides(Number(input.w), Number(input.h));
        const name = String(input.builtInName);
        expect({ value: env[name] }).toEqual(expected);
        return;
      }
      if ('alphaModFix' in input) {
        const amt = Number(input.alphaModFix);
        expect({ clamped: clampAlphaModFixAmt(amt) }).toEqual(expected);
        const clamped = Number((expected as { clamped: number }).clamped);
        expect(applyAlphaModFix(clamped, clamped)).toBe(clamped);
        return;
      }
      if ('hasDspDrawing' in input) {
        expect({
          source: resolveSmartArtRenderSource(input.hasDspDrawing === true, input.hasDataModel === true),
        }).toEqual(expected);
        return;
      }
      if ('smartArtPtType' in input) {
        expect({ semantic: isSemanticSmartArtPtType(String(input.smartArtPtType)) }).toEqual(expected);
        return;
      }
      throw new Error(`unhandled case ${c.id}`);
    });
  }
});

describe('SmartArt parseSmartArtDiagram', () => {
  const dataXml = `<?xml version="1.0"?>
<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst>
  <dgm:pt modelId="{0}" type="doc"><dgm:t><a:p><a:endParaRPr/></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{1}"><dgm:t><a:p><a:r><a:t>Alpha</a:t></a:r></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{2}" type="pres"><dgm:prSet/></dgm:pt>
  <dgm:pt modelId="{3}"><dgm:t><a:p><a:r><a:t>Beta</a:t></a:r></a:p></dgm:t></dgm:pt>
</dgm:ptLst><dgm:cxnLst>
  <dgm:cxn srcId="{0}" destId="{1}" srcOrd="0"/>
  <dgm:cxn srcId="{0}" destId="{3}" srcOrd="1"/>
</dgm:cxnLst></dgm:dataModel>`;

  const dspXml = `<?xml version="1.0"?>
<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="${A}">
  <dsp:spTree>
    <dsp:sp modelId="{1}">
      <dsp:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="2286000" cy="572700"/></a:xfrm></dsp:spPr>
      <dsp:txBody><a:p><a:r><a:t>Alpha</a:t></a:r></a:p></dsp:txBody>
    </dsp:sp>
  </dsp:spTree>
</dsp:drawing>`;

  it('prefers dsp drawing when present', () => {
    const r = parseSmartArtDiagram({ dataXml, drawingXml: dspXml, widthPt: 200, heightPt: 120 });
    expect(r?.source).toBe('dsp');
    expect(r?.altList).toEqual(['Alpha']);
    expect(r?.svg).toContain('<svg');
    expect(r?.svg).toContain('Alpha');
  });

  it('lays out from dataModel when dsp is absent', () => {
    const r = parseSmartArtDiagram({ dataXml, widthPt: 200, heightPt: 160 });
    expect(r?.source).toBe('dataModel');
    expect(r?.altList).toEqual(['Alpha', 'Beta']);
    expect(r?.svg).not.toContain('pres');
  });
});

describe('DOCX SmartArt integration', () => {
  const dataXml = `<?xml version="1.0"?>
<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst>
  <dgm:pt modelId="{1}"><dgm:t><a:p><a:r><a:t>Node One</a:t></a:r></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{2}" type="parTrans"><dgm:t><a:p><a:r><a:t>skip</a:t></a:r></a:p></dgm:t></dgm:pt>
</dgm:ptLst></dgm:dataModel>`;

  const smartArt = `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="2743200" cy="1828800"/><wp:docPr id="9" name="Diagram 9" descr="Org chart"/>
    <a:graphic xmlns:a="${A}"><a:graphicData uri="${DGM}"><dgm:relIds xmlns:dgm="${DGM}" r:dm="rId30"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

  it('produces ImageNode with altList and SVG asset', () => {
    const doc = parseDocument(
      makeDocx(smartArt, { 'word/diagrams/data1.xml': strToU8(dataXml) }, `<Relationship Id="rId30" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="diagrams/data1.xml"/>`),
    ) as FlowDocumentIR;
    const image = flowImages(doc)[0];
    expect(image?.kind).toBe('image');
    expect(image?.alt).toBe('Org chart');
    expect(image?.altList).toEqual(['Node One']);
    const asset = doc.assets[image!.assetId];
    expect(asset?.mimeType).toBe('image/svg+xml');
    expect(new TextDecoder().decode(asset!.bytes)).toContain('Node One');
  });
});

describe('PPTX SmartArt graphicFrame hook', () => {
  const dataXml = `<?xml version="1.0"?>
<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst>
  <dgm:pt modelId="{1}"><dgm:t><a:p><a:r><a:t>Slide node</a:t></a:r></a:p></dgm:t></dgm:pt>
</dgm:ptLst></dgm:dataModel>`;

  const frameXml = `<?xml version="1.0"?>
<p:graphicFrame xmlns:p="${P}" xmlns:a="${A}" xmlns:dgm="${DGM}" xmlns:r="${R}">
  <p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram 1" descr="Diagram alt"/></p:nvGraphicFramePr>
  <p:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="2743200"/></p:xfrm>
  <a:graphic><a:graphicData uri="${DGM}"><dgm:relIds r:dm="rIdDm"/></a:graphicData></a:graphic>
</p:graphicFrame>`;

  it('parseSmartArtGraphicFrame returns slide image content', () => {
    const archive = readArchive(
      zipSync({
        'ppt/diagrams/data1.xml': strToU8(dataXml),
      }),
    );
    const frame = parseXml(frameXml, 'slide1.xml');
    const assets: Record<string, { id: string; mimeType: string; bytes: Uint8Array; fileName: string }> = {};
    const el = parseSmartArtGraphicFrame(
      frame,
      {
        archive,
        assets,
        partPath: 'ppt/slides/slide1.xml',
        rels: {
          byId: new Map([
            [
              'rIdDm',
              {
                id: 'rIdDm',
                type: 'diagramData',
                target: '../diagrams/data1.xml',
                targetMode: 'Internal',
                partPath: 'ppt/diagrams/data1.xml',
              },
            ],
          ]),
          byType: new Map(),
        },
      },
      { id: 'shape-4', xPt: 0, yPt: 0, widthPt: 360, heightPt: 216, zIndex: 1 },
    );
    expect(el?.content.type).toBe('image');
    if (el?.content.type === 'image') {
      expect(el.content.image.altList).toEqual(['Slide node']);
      expect(el.content.image.alt).toBe('Diagram alt');
      expect(new TextDecoder().decode(assets[el.content.image.assetId]!.bytes)).toContain('Slide node');
    }
    expect(frame.localName).toBe('graphicFrame');
    expect(PML_NS).toContain('presentationml');
  });
});