import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import type { ImageNode, PresentationIR, SlideElement } from '../src/ir/types.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

type MediaRel = { id: string; target: string; bytes?: Uint8Array };

function makePptx(slideXml: string, media: readonly MediaRel[] = []): Uint8Array {
  const slideRels = media.map((m) => `<Relationship Id="${m.id}" Type="${R}/image" Target="../media/${m.target}"/>`).join('');
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    'ppt/presentation.xml': strToU8(`<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`),
    'ppt/slides/slide1.xml': strToU8(slideXml),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(`<Relationships xmlns="${REL}">${slideRels}</Relationships>`),
  };
  for (const m of media) if (m.bytes !== undefined) parts[`ppt/media/${m.target}`] = m.bytes;
  return zipSync(parts);
}

function slideXml(spTree: string): string {
  return `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${spTree}</p:spTree></p:cSld></p:sld>`;
}

function picture(
  id: number,
  blipInner: string,
  blipFillExtra: string,
  xfrmAttrs: string,
  rid = 'rIdImg',
): string {
  return `<p:pic>
    <p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
    <p:blipFill>${blipFillExtra}<a:blip r:embed="${rid}">${blipInner}</a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill>
    <p:spPr><a:xfrm ${xfrmAttrs}><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm></p:spPr>
  </p:pic>`;
}

function slideImages(doc: PresentationIR): ImageNode[] {
  const out: ImageNode[] = [];
  for (const slide of doc.slides) {
    for (const el of slide.elements) {
      if (el.content.type === 'image') out.push(el.content.image);
    }
  }
  return out;
}

function firstImageEl(doc: PresentationIR): SlideElement | undefined {
  return doc.slides[0]?.elements.find((el) => el.content.type === 'image');
}

describe('PPTX p:pic blipFill effects', () => {
  const media: MediaRel[] = [{ id: 'rIdImg', target: 'pic.png', bytes: PNG_1X1 }];

  it('maps a:alphaModFix to ImageNode.opacity', () => {
    const pic = picture(2, '<a:alphaModFix amt="20000"/>', '', '');
    const doc = parsePptx(makePptx(slideXml(pic), media));
    if (doc.kind !== 'presentation') throw new Error('expected presentation');
    const img = slideImages(doc)[0];
    expect(img?.opacity).toBeCloseTo(0.2, 3);
  });

  it('maps a:srcRect to ImageNode.crop (1/1000 %, clamped)', () => {
    const pic = picture(3, '', '<a:srcRect b="74799"/>', '');
    const doc = parsePptx(makePptx(slideXml(pic), media));
    if (doc.kind !== 'presentation') throw new Error('expected presentation');
    expect(slideImages(doc)[0]?.crop).toMatchObject({ bottomPct: 74.799, topPct: 0, leftPct: 0, rightPct: 0 });
  });

  it('records flipH and flipV on ImageNode, rotation on SlideElement only', () => {
    const pic = picture(4, '', '', 'flipH="1" flipV="1" rot="5400000"');
    const doc = parsePptx(makePptx(slideXml(pic), media));
    if (doc.kind !== 'presentation') throw new Error('expected presentation');
    const img = slideImages(doc)[0];
    const el = firstImageEl(doc);
    expect(img).toMatchObject({ flipH: true, flipV: true });
    expect(img?.rotationDeg).toBeUndefined();
    expect(el?.rotationDeg).toBeCloseTo(90, 3);
  });

  it('renders crop, flip, and opacity for slide pictures without double rotation', () => {
    const pic = picture(
      5,
      '<a:alphaModFix amt="50000"/>',
      '<a:srcRect t="10000" r="0" b="0" l="0"/>',
      'flipH="1"',
    );
    const doc = parsePptx(makePptx(slideXml(pic), media));
    if (doc.kind !== 'presentation') throw new Error('expected presentation');
    const assetId = slideImages(doc)[0]?.assetId ?? '';
    const { html } = renderDocumentToHtml(doc, {
      assetUrls: new Map([[assetId, 'blob:pic']]),
    });
    expect(html).toContain('odv-image-crop');
    expect(html).toContain('opacity: 0.5');
    expect(html).toContain('scaleX(-1)');
    expect(html.match(/rotate\([^)]+\)/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });
});

const ZENODO =
  process.env.ODV_ZENODO_PPTX ??
  join(dirname(fileURLToPath(import.meta.url)), '../../../tools/validation/.cache/external-corpus/pptx/zenodo-7089856-understanding-metadata-item-records-for-el.pptx');

describe('zenodo-7089856 slide 1 pictures', () => {
  it('parses background opacity, banner crop, and horizontal flip when corpus is cached', () => {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(ZENODO));
    } catch {
      return;
    }
    const doc = parsePptx(bytes);
    if (doc.kind !== 'presentation') throw new Error('expected presentation');
    const images = slideImages(doc);
    expect(images.some((img) => img.opacity !== undefined && img.opacity < 0.25)).toBe(true);
    expect(images.some((img) => img.crop?.bottomPct !== undefined && img.crop.bottomPct > 70)).toBe(true);
    expect(images.some((img) => img.flipH === true)).toBe(true);
  });
});