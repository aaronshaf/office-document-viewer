import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  parseXml,
  transcodeMetafileToSvg,
  type FlowDocumentIR,
  type ImageNode,
  type ParagraphBlock,
} from '../src/index.js';
import type { XmlElement } from '../src/xml/parser.js';
import {
  evaluateVmlFormula,
  projectVmlPathToSvg,
  resolveVmlShapePathAttribute,
} from '../src/formats/docx/drawing.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const V = 'urn:schemas-microsoft-com:vml';
const W10 = 'urn:schemas-microsoft-com:office:word';

class Buf {
  readonly bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  i32(v: number): this {
    return this.u32(v >>> 0);
  }
  f32(v: number): this {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v, true);
    return this.raw([...new Uint8Array(buf)]);
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.u8(b[i]!);
    return this;
  }
  get length(): number {
    return this.bytes.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function emfRecord(type: number, payload: Buf = new Buf()): Buf {
  const total = 8 + payload.bytes.length;
  const pad = (4 - (total % 4)) % 4;
  return new Buf().u32(type).u32(total + pad).raw(payload.bytes).raw(new Array(pad).fill(0));
}

function emf(records: Buf[]): Uint8Array {
  const header = new Buf()
    .i32(0).i32(0).i32(500).i32(500)
    .i32(0).i32(0).i32(13229).i32(13229)
    .u32(0x464d4520).u32(0x10000).u32(0).u32(1).u16(1).u16(0).u32(0).u32(0).u32(0)
    .i32(500).i32(500).i32(132).i32(132);
  const body = new Buf().raw(emfRecord(1, header).bytes);
  for (const r of records) body.raw(r.bytes);
  body.raw(emfRecord(14, new Buf().u32(0).u32(0).u32(0)).bytes);
  const bytes = body.done();
  new DataView(bytes.buffer).setUint32(48, bytes.length, true);
  return bytes;
}

const svgText = (u8: Uint8Array | undefined): string => (u8 === undefined ? '' : new TextDecoder().decode(u8));

function makeDocx(body: string): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:v="${V}" xmlns:w10="${W10}">
<w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"></Relationships>`),
  });
}

const vmlShape = (attrs: string, inner = ''): string =>
  `<w:p><w:r><w:pict><v:shape ${attrs}>${inner}</v:shape></w:pict></w:r></w:p>`;

const vmlStyle =
  'style="position:absolute;margin-left:0;margin-top:0;width:100pt;height:100pt;mso-position-horizontal-relative:page;mso-position-horizontal:absolute;mso-position-vertical-relative:page;mso-position-vertical:absolute"';

function firstImage(doc: FlowDocumentIR): ImageNode {
  const p = doc.sections.flatMap((s) => s.blocks).find((b): b is ParagraphBlock => b.kind === 'paragraph');
  const img = p?.children.find((c): c is ImageNode => c.kind === 'image');
  if (img === undefined) throw new Error('expected image node');
  return img;
}

describe('metafile.emf.worldTransformModes', () => {
  it('applies EMR_SETWORLDTRANSFORM and EMR_MODIFYWORLDTRANSFORM to painted geometry', () => {
    const bytes = emf([
      emfRecord(35, new Buf().f32(2).f32(0).f32(0).f32(2).f32(10).f32(20)),
      emfRecord(37, new Buf().u32(0x80000005)),
      emfRecord(37, new Buf().u32(0x80000007)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(10).i32(10)),
      emfRecord(36, new Buf().f32(1).f32(0).f32(0).f32(1).f32(5).f32(0).u32(3)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(10).i32(10)),
    ]);
    const svg = svgText(transcodeMetafileToSvg(bytes));
    expect(svg).toContain('<rect x="10" y="20" width="20" height="20"');
    expect(svg).toContain('<rect x="20" y="20" width="20" height="20"');
  });

  it('preserves uniform scale under MM_ISOTROPIC with window and viewport extents', () => {
    const bytes = emf([
      emfRecord(17, new Buf().u32(7)),
      emfRecord(10, new Buf().i32(0).i32(0)),
      emfRecord(9, new Buf().i32(100).i32(50)),
      emfRecord(11, new Buf().i32(0).i32(0)),
      emfRecord(12, new Buf().i32(200).i32(200)),
      emfRecord(37, new Buf().u32(0x80000004)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(100).i32(50)),
    ]);
    const svg = svgText(transcodeMetafileToSvg(bytes));
    expect(svg).toMatch(/width="200" height="100"|width="100" height="50"/);
  });
});

describe('metafile.emf.dcStackAndClipping', () => {
  it('replays save/restore DC, intersect clip, and clip-path markup', () => {
    const bytes = emf([
      emfRecord(37, new Buf().u32(0x80000004)),
      emfRecord(37, new Buf().u32(0x80000007)),
      emfRecord(30, new Buf().i32(0).i32(0).i32(80).i32(80)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(200).i32(200)),
      emfRecord(33),
      emfRecord(30, new Buf().i32(20).i32(20).i32(60).i32(60)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(200).i32(200)),
      emfRecord(34, new Buf().i32(-1)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(200).i32(200)),
    ]);
    const svg = svgText(transcodeMetafileToSvg(bytes));
    expect(svg).toContain('<clipPath id="ec1"');
    expect(svg).toContain('clip-path="url(#ec1)"');
    expect(svg.match(/<rect /g)?.length).toBe(3);
  });

  it('applies EMR_BEGINPATH / EMR_ENDPATH / EMR_SELECTCLIPPATH', () => {
    const bytes = emf([
      emfRecord(37, new Buf().u32(0x80000004)),
      emfRecord(37, new Buf().u32(0x80000007)),
      emfRecord(59),
      emfRecord(27, new Buf().i32(10).i32(10)),
      emfRecord(54, new Buf().i32(90).i32(10)),
      emfRecord(54, new Buf().i32(90).i32(90)),
      emfRecord(54, new Buf().i32(10).i32(90)),
      emfRecord(60),
      emfRecord(67, new Buf().u32(5)),
      emfRecord(43, new Buf().i32(0).i32(0).i32(200).i32(200)),
    ]);
    const svg = svgText(transcodeMetafileToSvg(bytes));
    expect(svg).toContain('<clipPath id="ec1"');
    expect(svg).toContain('clip-path="url(#ec1)"');
  });
});

describe('vml.path.commands', () => {
  it('projects cubic, relative, quadratic and arc commands', () => {
    const cubic = projectVmlPathToSvg('m 0,0 c 100,0 100,100 100,100 e', [0, 0], [100, 100], 50, 50);
    expect(cubic?.[0]?.d).toContain('C');
    const rel = projectVmlPathToSvg('m 0,0 r 10,0 10,10 e', [0, 0], [100, 100], 100, 100);
    expect(rel?.[0]?.d).toContain('L10');
    const qb = projectVmlPathToSvg('m 0,0 qb 50,0 100,0 e', [0, 0], [100, 100], 100, 100);
    expect(qb?.[0]?.d).toContain('Q');
    const at = projectVmlPathToSvg('m 0,50 at 0,0 100,100 100,50 e', [0, 0], [100, 100], 100, 100);
    expect(at?.[0]?.d).toContain(' A');
    const flags = projectVmlPathToSvg('m 0,0 l 100,0 x nf m 0,50 l 100,50 ns e', [0, 0], [100, 100], 100, 100);
    expect(flags?.length).toBe(2);
    expect(flags?.[0]?.fill).toBe(true);
    expect(flags?.[1]?.stroke).toBe(false);
  });
});

describe('vml.formulas.adjustValuesAndFormulas', () => {
  it('evaluates v:f eqn and substitutes into path attributes', () => {
    expect(evaluateVmlFormula('sum #0 500', [250], [])).toBe(750);
    expect(evaluateVmlFormula('mid @0 #1', [10, 90], [40])).toBe(65);
    const shape = parseXml(
      `<v:shape xmlns:v="${V}" adj="1000" path="m 0,0 l @1,0 e"><v:formulas><v:f eqn="val #0"/><v:f eqn="prod @0 2"/></v:formulas></v:shape>`,
    ) as XmlElement;
    expect(resolveVmlShapePathAttribute(shape)).toBe('m 0,0 l 2000,0 e');
  });
});

describe('vml.shape.shadowExtrusionWrap', () => {
  it('maps w10:wrap to ImageNode.layout and paints v:shadow as SVG filter', () => {
    const doc = parseDocument(
      makeDocx(
        vmlShape(
          `${vmlStyle} fillcolor="#ff0000" stroked="f" path="m 0,0 l 1000,0 l 1000,1000 l 0,1000 x e"`,
          `<w10:wrap type="square"/><v:shadow on="t" color="#333333" offset="2pt,3pt"/>`,
        ),
      ),
    ) as FlowDocumentIR;
    const img = firstImage(doc);
    expect(img.layout).toEqual({ wrap: 'square' });
    const svg = new TextDecoder().decode(doc.assets[img.assetId]!.bytes);
    expect(svg).toContain('<feDropShadow');
    expect(svg).toContain('flood-color="#333333"');
    expect(svg).not.toMatch(/javascript:|href="http/i);
  });
});