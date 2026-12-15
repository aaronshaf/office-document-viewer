/**
 * Campaign 3 Round 7 — facts-grounded ODP, PPTX and ODT visual parity guards.
 *
 * Each assertion pins a spec-stated rule that the Round 7 changes rely on:
 * - ODF 1.3 §19.6 `text:anchor-type`: only `as-char` frames occupy line-box height, so a floating
 *   figure in a header paragraph adds nothing to the header's flow height.
 * - ODF presentation placeholders: header / footer / date-time / page-number frames on a master page
 *   are field placeholders, not drawable literal text.
 * - ODF `presentation:style-name` automatic styles inherit the named master presentation style.
 * - ECMA-376 presetShapeDefinitions `stripedRightArrow` (adj1 shaft thickness, adj2 head length).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type PresentationIR } from '../src/index.js';
import { presetGeomToPath } from '../src/formats/pptx/shapes.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');
const CM_TO_PT = 72 / 2.54;

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
].join(' ');

/** 1×1 PNG, enough for the image pipeline to register an asset. */
const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92, 0xef,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/**
 * Minimal ODT with one master page whose header holds a 4 cm image (`anchor` selects `as-char` or a
 * floating `char` anchor). The header paragraph also carries one text line.
 */
function odtWithHeaderImage(anchor: 'as-char' | 'char'): Uint8Array {
  const frameStyle =
    anchor === 'as-char'
      ? ''
      : '<style:style style:name="Mfr1" style:family="graphic" style:parent-style-name="Graphics"><style:graphic-properties style:wrap="dynamic" style:vertical-pos="from-top" style:vertical-rel="paragraph" style:horizontal-pos="from-left" style:horizontal-rel="paragraph"/></style:style>';
  const frameStyleName = anchor === 'as-char' ? '' : ' draw:style-name="Mfr1"';
  const frame = `<draw:frame${frameStyleName} draw:name="Image1" text:anchor-type="${anchor}" svg:width="4cm" svg:height="4cm" draw:z-index="0"><draw:image xlink:href="Pictures/h.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`;
  const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS} office:version="1.3"><office:body><office:text><text:p text:style-name="Standard">Body text.</text:p></office:text></office:body></office:document-content>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${NS} office:version="1.3"><office:font-face-decls/><office:styles><style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/><style:style style:name="Graphics" style:family="graphic"/></office:styles><office:automatic-styles><style:page-layout style:name="Mpm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/><style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.499cm"/></style:header-style><style:footer-style/></style:page-layout>${frameStyle}</office:automatic-styles><office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Mpm1"><style:header><text:p text:style-name="Standard">${frame}Header words.</text:p></style:header></style:master-page></office:master-styles></office:document-styles>`;
  const manifest = `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="Pictures/h.png" manifest:media-type="image/png"/></manifest:manifest>`;
  return zipSync({
    mimetype: [strToU8('application/vnd.oasis.opendocument.text'), { level: 0 }],
    'content.xml': strToU8(content),
    'styles.xml': strToU8(styles),
    'META-INF/manifest.xml': strToU8(manifest),
    'Pictures/h.png': PNG_1X1,
  });
}

function loadPublic(name: string): Uint8Array | undefined {
  const path = resolve(PUBLIC_DOCS, name);
  return existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
}

describe('ODF §19.6 floating header figures (ODT)', () => {
  it('an as-char header figure sets the header height and pushes the body origin down', () => {
    const doc = parseDocument(odtWithHeaderImage('as-char')) as FlowDocumentIR;
    const top = doc.sections[0]!.pageSetup.marginsPt.top;
    // 2 cm page margin + 4 cm inline figure + 0.499 cm header spacing.
    expect(top).toBeGreaterThanOrEqual(2 * CM_TO_PT + 4 * CM_TO_PT);
  });

  it('a floating (char-anchored) header figure takes no flow height', () => {
    const doc = parseDocument(odtWithHeaderImage('char')) as FlowDocumentIR;
    const section = doc.sections[0]!;
    const top = section.pageSetup.marginsPt.top;
    // The header paragraph still parses the floating figure (it is not dropped) …
    const headerImage = section.header?.defaultBlocks?.[0];
    expect(headerImage?.kind).toBe('paragraph');
    const floats = headerImage?.kind === 'paragraph' ? headerImage.children.filter((c) => c.kind === 'image') : [];
    expect(floats.length).toBe(1);
    expect(floats[0]?.kind === 'image' ? floats[0].layout?.wrap : undefined).toBe('square');
    // … but only the 2 cm margin, one text line and the 0.499 cm spacing set the body origin.
    expect(top).toBeLessThan(2 * CM_TO_PT + 2 * CM_TO_PT);
  });
});

describe('ODP master-page field placeholders and placeholder style inheritance', () => {
  const bytes = loadPublic('lo-odp-tile-background.odp');
  const itMaybe = bytes === undefined ? it.skip : it;

  itMaybe('does not draw the master page-number placeholder literally', () => {
    const doc = parseDocument(bytes!) as PresentationIR;
    const literal = doc.slides[0]!.elements.some((el) =>
      el.content.type === 'text'
        ? el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'field' && c.fallbackText === '<number>'))
        : false,
    );
    expect(literal).toBe(false);
    const texts: string[] = [];
    for (const el of doc.slides[0]!.elements) {
      if (el.content.type !== 'text') continue;
      for (const b of el.content.blocks) {
        if (b.kind !== 'paragraph') continue;
        for (const c of b.children) if (c.kind === 'text') texts.push(c.text);
      }
    }
    expect(texts.some((t) => t.includes('<number>'))).toBe(false);
  });

  itMaybe('inherits the master title placeholder paragraph alignment and colour', () => {
    const doc = parseDocument(bytes!) as PresentationIR;
    const title = doc.slides[0]!.elements.find(
      (el) => el.content.type === 'text' && el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === 'Slide 1')),
    );
    expect(title).toBeDefined();
    const para = title!.content.type === 'text' ? title!.content.blocks[0] : undefined;
    expect(para?.kind === 'paragraph' ? para.style.alignment : undefined).toBe('center');
    const run = para?.kind === 'paragraph' ? para.children.find((c) => c.kind === 'text') : undefined;
    expect(run?.kind === 'text' ? run.style.color : undefined).toBe('#006699');
  });
});

describe('ECMA-376 stripedRightArrow preset geometry', () => {
  it('draws two stripes and a shaft-plus-head body as three closed subpaths', () => {
    const d = presetGeomToPath('stripedRightArrow', 100, 40, undefined);
    expect(d).toBeDefined();
    expect((d!.match(/M /g) ?? []).length).toBe(3);
    expect((d!.match(/Z/g) ?? []).length).toBe(3);
  });

  it('places the arrow tip at (w, h/2) and the first stripe at [0, ss/32]', () => {
    const d = presetGeomToPath('stripedRightArrow', 100, 40, undefined)!;
    expect(d).toContain('L 100 20');
    // ss = min(100, 40) = 40 → stripe width ss/32 = 1.25.
    expect(d.startsWith('M 0 10 L 1.25 10 L 1.25 30 L 0 30 Z')).toBe(true);
  });

  it('pins the shaft thickness (adj1) to the [0, 100000] range', () => {
    // adj1 default 50000 → shaft spans h/2 ∓ (h/2)·0.5 = [10, 30] for h = 40.
    const d = presetGeomToPath('stripedRightArrow', 100, 40, undefined)!;
    expect(d).toContain('M 0 10 ');
    expect(d).toContain(' 30 Z');
  });
});
