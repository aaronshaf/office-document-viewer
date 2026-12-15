/**
 * Spec-grounded guards for the lowest-scoring ODF visual-parity documents.
 *
 * - ODF 1.3 §19.145 `draw:enhanced-path` `U` (ellipse) and §16.2 / §20.141 default graphic fill
 *   on master-page custom-shapes.
 * - ODF 1.3 §9.2.1 master-page field placeholders (`presentation:class` header/footer/date-time/
 *   page-number) keep their frame geometry; slide values come from `presentation:use-*-name`.
 * - ODF 1.3 §19.166 / §20.127–20.131 / §20.341 tiled `draw:fill="bitmap"` original size + ref-point.
 * - ODF 1.3 §19.6 / §20.393 floating frames; §20.251 contextual spacing.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdp, parseOdt } from '../src/formats/odf/index.js';
import { validateDocumentIR, type FlowDocumentIR, type ParagraphBlock, type PresentationIR } from '../src/index.js';

const PUBLIC = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../apps/viewer/public/test-documents');
const CM = 72 / 2.54;

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0"',
].join(' ');

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92, 0xef,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function loadPublic(name: string): Uint8Array | undefined {
  const path = resolve(PUBLIC, name);
  return existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
}

function makeOdp(contentXml: string, stylesXml?: string, pictures?: Record<string, Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  if (pictures !== undefined) Object.assign(files, pictures);
  return zipSync(files);
}

function makeOdt(contentXml: string, stylesXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  return zipSync(files);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

function slideTexts(slide: PresentationIR['slides'][number]): string[] {
  const texts: string[] = [];
  for (const el of slide.elements) {
    if (el.content.type !== 'text') continue;
    for (const b of el.content.blocks) {
      if (b.kind !== 'paragraph') continue;
      for (const c of b.children) {
        if (c.kind === 'text') texts.push(c.text);
        if (c.kind === 'field') texts.push(c.fallbackText);
      }
    }
  }
  return texts;
}

function lengthsPt(position: string | undefined): number[] {
  return (position ?? '').split(/\s+/).map((t) => Number.parseFloat(t));
}

describe('ODF 1.3 tiled bitmap fill + master-page graphics (ODP)', () => {
  it('converts enhanced-path U ellipses and applies the graphic-family default fill-color', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:default-style style:family="graphic">
          <style:graphic-properties draw:fill-color="#729fcf" svg:stroke-color="#3465a4"/>
        </style:default-style>
      </office:styles>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Default" style:page-layout-name="PM1">
          <draw:custom-shape presentation:style-name="prOval" svg:width="2cm" svg:height="1cm" svg:x="25.2cm" svg:y="1cm">
            <draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="ellipse"
              draw:enhanced-path="U 10800 10800 10800 10800 0 360 Z N"/>
          </draw:custom-shape>
        </style:master-page>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="prOval" style:family="presentation">
          <style:graphic-properties draw:textarea-vertical-align="middle"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:presentation>
        <draw:page draw:name="S1" draw:master-page-name="Default"/>
      </office:presentation></office:body>
    </office:document-content>`;
    const pres = parseOdp(makeOdp(content, styles));
    validateDocumentIR(pres);
    const oval = pres.slides[0]?.elements.find((el) => el.content.type === 'shape');
    expect(oval).toBeDefined();
    if (oval?.content.type !== 'shape') return;
    expect(oval.content.fill).toBe('#729fcf');
    expect(oval.content.svgPath).toMatch(/A /);
    expect(oval.content.svgPath).not.toMatch(/\bU\b/);
    expect(oval.content.svgViewBox).toBe(`0 0 ${Number((2 * CM).toFixed(3))} ${Number((1 * CM).toFixed(3))}`);
    expect(oval.xPt).toBeCloseTo(25.2 * CM, 1);
    expect(oval.yPt).toBeCloseTo(1 * CM, 1);
    expect(oval.widthPt).toBeCloseTo(2 * CM, 1);
    expect(oval.heightPt).toBeCloseTo(1 * CM, 1);
  });

  it('places master footer / date-time / page-number placeholders at the frame coordinates', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Default" style:page-layout-name="PM1" draw:style-name="Mdp">
          <draw:frame svg:width="6.523cm" svg:height="1.086cm" svg:x="1.4cm" svg:y="14.348cm" presentation:class="date-time">
            <draw:text-box><text:p><presentation:date-time/></text:p></draw:text-box>
          </draw:frame>
          <draw:frame svg:width="8.875cm" svg:height="1.086cm" svg:x="9.576cm" svg:y="14.348cm" presentation:class="footer">
            <draw:text-box><text:p><presentation:footer/></text:p></draw:text-box>
          </draw:frame>
          <draw:frame svg:width="6.523cm" svg:height="1.086cm" svg:x="20.076cm" svg:y="14.348cm" presentation:class="page-number">
            <draw:text-box><text:p><text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box>
          </draw:frame>
        </style:master-page>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="Mdp" style:family="drawing-page">
          <style:drawing-page-properties presentation:display-footer="true" presentation:display-page-number="true" presentation:display-date-time="true"/>
        </style:style>
        <number:date-style style:name="D3"><number:day number:style="long"/><number:text>.</number:text><number:month number:style="long"/><number:text>.</number:text><number:year/></number:date-style>
      </office:automatic-styles>
      <office:body><office:presentation>
        <presentation:footer-decl presentation:name="ftr1">footer sample</presentation:footer-decl>
        <presentation:date-time-decl presentation:name="dtd1" presentation:source="current-date" style:data-style-name="D3"/>
        <draw:page draw:name="S1" draw:style-name="Mdp" draw:master-page-name="Default"
          presentation:use-footer-name="ftr1" presentation:use-date-time-name="dtd1"/>
      </office:presentation></office:body>
    </office:document-content>`;
    const pres = parseOdp(makeOdp(content, styles));
    validateDocumentIR(pres);
    const slide = pres.slides[0]!;
    const texts = slideTexts(slide);
    expect(texts.some((t) => t.includes('<number>'))).toBe(false);
    expect(texts).toContain('footer sample');
    expect(texts).toContain('1');
    const footer = slide.elements.find(
      (el) => el.content.type === 'text' && el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === 'footer sample')),
    );
    expect(footer?.xPt).toBeCloseTo(9.576 * CM, 1);
    expect(footer?.yPt).toBeCloseTo(14.348 * CM, 1);
    const pageNo = slide.elements.find(
      (el) => el.content.type === 'text' && el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === '1')),
    );
    expect(pageNo?.xPt).toBeCloseTo(20.076 * CM, 1);
    const dt = slide.elements.find(
      (el) =>
        el.content.type === 'text' &&
        el.content.blocks.some((b) =>
          b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && /^\d{2}\.\d{2}\.\d{2,4}$/.test(c.text)),
        ),
    );
    expect(dt?.xPt).toBeCloseTo(1.4 * CM, 1);
  });

  const tileBytes = loadPublic('lo-odp-tile-background.odp');
  const itTile = tileBytes === undefined ? it.skip : it;

  itTile('parses lo-odp-tile-background.odp tile size, master wave, oval fill, and footer geometry', () => {
    const pres = parseOdp(tileBytes!) as PresentationIR;
    validateDocumentIR(pres);
    const slide = pres.slides[0]!;
    expect(slide.backgroundImageRepeat).toBe('repeat');
    expect(slide.backgroundImagePosition).toBe('center');
    expect(slide.backgroundImageSizePt?.widthPt).toBeCloseTo(122.88, 2);
    expect(slide.backgroundColor).toBe('#069a2e');

    const wave = slide.elements.find((el) => el.content.type === 'image' && (el.widthPt ?? 0) > 700);
    expect(wave).toBeDefined();
    expect(wave?.yPt).toBeCloseTo(12.096 * CM, 1);

    const oval = slide.elements.find(
      (el) => el.content.type === 'shape' && Math.abs(el.xPt - 25.2 * CM) < 2,
    );
    expect(oval?.content.type === 'shape' ? oval.content.fill : undefined).toBe('#729fcf');
    expect(oval?.content.type === 'shape' ? oval.content.svgPath : '').toMatch(/A /);

    const footer = slide.elements.find(
      (el) =>
        el.content.type === 'text' &&
        el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === 'footer sample')),
    );
    expect(footer?.xPt).toBeCloseTo(9.576 * CM, 1);
    expect(slideTexts(slide).some((t) => t.includes('<number>'))).toBe(false);
  });

  itTile('formats lo-odp-tile-background.odp master fields, title, and outline from the ODF style chain', () => {
    const slide = (parseOdp(tileBytes!) as PresentationIR).slides[0]!;
    const textEl = (needle: string) =>
      slide.elements.find(
        (el) =>
          el.content.type === 'text' &&
          el.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === needle)),
      );
    const para = (el: ReturnType<typeof textEl>): ParagraphBlock => {
      if (el?.content.type !== 'text') throw new Error('expected a text element');
      return el.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph')!;
    };
    const run = (p: ParagraphBlock) => p.children.find((c) => c.kind === 'text');

    // Master-page automatic styles (MP5 / MP3 / MT1 in styles.xml) resolve in the styles scope.
    const footer = para(textEl('footer sample'));
    expect(footer.style.alignment).toBe('center');
    const pageNo = para(textEl('1'));
    expect(pageNo.style.alignment).toBe('end');
    // No font in the chain: the graphic-family default-style (Liberation Serif) formats the field text; MT1 sets 14pt.
    const footerRun = run(footer);
    expect(footerRun?.kind === 'text' ? footerRun.style.fontFamily : undefined).toBe('Liberation Serif');
    expect(footerRun?.kind === 'text' ? footerRun.style.fontSizePt : undefined).toBe(14);

    // Title: presentation style parent `draw:textarea-vertical-align="middle"` reaches the frame.
    const title = textEl('Slide 1');
    expect(title?.content.type === 'text' ? title.content.verticalAlign : undefined).toBe('middle');

    // Outline: legacy list level `text:space-before` 0.3cm + `text:min-label-width` 0.9cm, bullet at 45% of 24pt.
    const item = para(textEl('Item 1'));
    expect(item.style.indentLeftPt).toBeCloseTo(1.2 * CM, 2);
    expect(item.style.firstLineIndentPt).toBeCloseTo(-0.9 * CM, 2);
    expect(item.list?.markerStyle?.fontSizePt).toBeCloseTo(10.8, 2);
  });

  it('offsets the tile grid by draw:fill-image-ref-point-x/-y as a percentage of the tile size', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <draw:fill-image draw:name="T" xlink:href="Pictures/t.png" xlink:type="simple"/>
      </office:styles>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles>
    </office:document-styles>`;
    const slideWith = (extra: string) => `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="dp1" style:family="drawing-page">
          <style:drawing-page-properties draw:fill="bitmap" draw:fill-image-name="T" style:repeat="repeat"
            draw:fill-image-width="4cm" draw:fill-image-height="2cm" ${extra}/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:presentation>
        <draw:page draw:name="S1" draw:style-name="dp1" draw:master-page-name="Default"/>
      </office:presentation></office:body>
    </office:document-content>`;
    const parse = (extra: string) =>
      parseOdp(makeOdp(slideWith(extra), styles, { 'Pictures/t.png': PNG_1X1 })).slides[0]!;

    // Zero offsets keep the named point: bottom-right aligns tile and slide bottom-right corners.
    expect(parse('draw:fill-image-ref-point="bottom-right"').backgroundImagePosition).toBe('right bottom');
    // top-left + (25%, 50%) of the 4cm x 2cm tile = (1cm, 1cm).
    const shifted = parse('draw:fill-image-ref-point="top-left" draw:fill-image-ref-point-x="25%" draw:fill-image-ref-point-y="50%"');
    const [sx, sy] = lengthsPt(shifted.backgroundImagePosition);
    expect(sx).toBeCloseTo(CM, 1);
    expect(sy).toBeCloseTo(CM, 1);
    // center + (-10%, 0%): centre tile origin (slide - tile) / 2 minus 10% of the tile width.
    const centred = parse('draw:fill-image-ref-point="center" draw:fill-image-ref-point-x="-10%" draw:fill-image-ref-point-y="0%"');
    const slideW = 28 * CM;
    const slideH = 15.75 * CM;
    const x = (slideW - 4 * CM) / 2 - 0.1 * 4 * CM;
    const y = (slideH - 2 * CM) / 2;
    const [cx, cy] = lengthsPt(centred.backgroundImagePosition);
    expect(cx).toBeCloseTo(x, 1);
    expect(cy).toBeCloseTo(y, 1);
  });

  it('never draws master-page title / outline layout objects, even without presentation:placeholder', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Default" style:page-layout-name="PM1">
          <draw:frame svg:width="10cm" svg:height="2cm" svg:x="1cm" svg:y="1cm" presentation:class="title">
            <draw:text-box><text:p>Click to edit Master title style</text:p></draw:text-box>
          </draw:frame>
          <draw:frame svg:width="10cm" svg:height="5cm" svg:x="1cm" svg:y="4cm" presentation:class="outline">
            <draw:text-box><text:list><text:list-item><text:p>Click to edit Master text styles</text:p></text:list-item></text:list></draw:text-box>
          </draw:frame>
          <draw:frame svg:width="10cm" svg:height="2cm" svg:x="1cm" svg:y="12cm">
            <draw:text-box><text:p>Static master text</text:p></draw:text-box>
          </draw:frame>
        </style:master-page>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:body><office:presentation>
        <draw:page draw:name="S1" draw:master-page-name="Default"/>
      </office:presentation></office:body>
    </office:document-content>`;
    const texts = slideTexts(parseOdp(makeOdp(content, styles)).slides[0]!);
    expect(texts).toEqual(['Static master text']);
  });
});

describe('ODF 1.3 floating wrap and section background (ODT)', () => {
  it('maps fo:margin on a floating frame onto wrapDistancePt', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Graphics" style:family="graphic">
          <style:graphic-properties style:wrap="parallel" fo:margin-left="0.2cm" fo:margin-right="0.2cm" style:horizontal-pos="left"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:body><office:text>
        <text:p>Hello <draw:frame draw:style-name="Graphics" text:anchor-type="char" svg:width="1cm" svg:height="1cm">
          <draw:image xlink:href="Pictures/t.png" xlink:type="simple"/>
        </draw:frame> world</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(
      zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(content),
        'styles.xml': strToU8(styles),
        'Pictures/t.png': PNG_1X1,
      }),
    );
    const img = paragraphs(doc)[0]?.children.find((c) => c.kind === 'image');
    expect(img?.kind).toBe('image');
    if (img?.kind !== 'image') return;
    expect(img.layout?.wrap).toBe('square');
    expect(img.layout?.wrapDistancePt).toBeCloseTo(0.2 * CM, 2);
  });

  it('does not copy text:section fo:background-color onto paragraph boxes (ODF §17.11 is a section area)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:style style:name="Sect1" style:family="section">
          <style:section-properties fo:background-color="#e6e6fa"/>
        </style:style>
      </office:automatic-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="Sect1" style:family="section">
          <style:section-properties fo:background-color="#e6e6fa"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:section text:style-name="Sect1" text:name="Section1">
          <text:p>Inside</text:p>
        </text:section>
        <text:p>Outside</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    const paras = paragraphs(doc);
    expect(paras[0]?.children.some((c) => c.kind === 'text' && c.text === 'Inside')).toBe(true);
    expect(paras[0]?.style.backgroundColor).toBeUndefined();
    expect(paras[1]?.style.backgroundColor).toBeUndefined();
  });

  const wrapBytes = loadPublic('lo-odt-floating-wrap.odt');
  const itWrap = wrapBytes === undefined ? it.skip : it;
  itWrap('keeps lo-odt-floating-wrap.odt on one page-worth of body origin (floating header figure)', () => {
    const doc = parseOdt(wrapBytes!) as FlowDocumentIR;
    validateDocumentIR(doc);
    const top = doc.sections[0]!.pageSetup.marginsPt.top;
    expect(top).toBeGreaterThan(2 * CM);
    expect(top).toBeLessThan(2 * CM + 2 * CM);
    const header = doc.sections[0]!.header?.defaultBlocks?.[0];
    const floats = header?.kind === 'paragraph' ? header.children.filter((c) => c.kind === 'image') : [];
    expect(floats).toHaveLength(1);
    expect(floats[0]?.kind === 'image' ? floats[0].layout?.wrap : undefined).toBe('square');
  });

  itWrap('maps lo-odt-floating-wrap.odt header from-left + svg:x/svg:y and footnote horizontal-pos=center', () => {
    const doc = parseOdt(wrapBytes!) as FlowDocumentIR;
    const header = doc.sections[0]!.header?.defaultBlocks?.[0];
    const headerImg = header?.kind === 'paragraph' ? header.children.find((c) => c.kind === 'image') : undefined;
    expect(headerImg?.kind).toBe('image');
    if (headerImg?.kind !== 'image') return;
    expect(headerImg.layout?.wrap).toBe('square');
    expect(headerImg.layout?.align).toBe('left');
    expect(headerImg.layout?.wrapDistancePt).toBe(0);
    const headerExt = headerImg.layout as { offsetXPt?: number; offsetYPt?: number };
    expect(headerExt.offsetXPt).toBeCloseTo(0.268 * CM, 2);
    expect(headerExt.offsetYPt).toBeCloseTo(-0.173 * CM, 2);

    const footnoteImgs = Object.values(doc.footnotes).flatMap((n) =>
      n.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children.filter((c) => c.kind === 'image') : [])),
    );
    expect(footnoteImgs).toHaveLength(1);
    const fnImg = footnoteImgs[0];
    expect(fnImg?.kind).toBe('image');
    if (fnImg?.kind !== 'image') return;
    expect(fnImg.layout?.wrap).toBe('square');
    expect(fnImg.layout?.align).toBe('center');
    expect(fnImg.layout?.wrapDistancePt).toBe(0);
  });

  it('maps style:horizontal-pos=from-left + svg:x/svg:y onto wrapDistance 0 and frame offsets', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Graphics" style:family="graphic">
          <style:graphic-properties style:wrap="dynamic" style:horizontal-pos="from-left" style:vertical-pos="from-top"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:body><office:text>
        <text:p>Hello <draw:frame draw:style-name="Graphics" text:anchor-type="char" svg:x="0.268cm" svg:y="-0.173cm" svg:width="1cm" svg:height="1cm">
          <draw:image xlink:href="Pictures/t.png" xlink:type="simple"/>
        </draw:frame> world</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(
      zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(content),
        'styles.xml': strToU8(styles),
        'Pictures/t.png': PNG_1X1,
      }),
    );
    const img = paragraphs(doc)[0]?.children.find((c) => c.kind === 'image');
    expect(img?.kind).toBe('image');
    if (img?.kind !== 'image') return;
    expect(img.layout?.wrap).toBe('square');
    expect(img.layout?.align).toBe('left');
    expect(img.layout?.wrapDistancePt).toBe(0);
    const ext = img.layout as { offsetXPt?: number; offsetYPt?: number };
    expect(ext.offsetXPt).toBeCloseTo(0.268 * CM, 2);
    expect(ext.offsetYPt).toBeCloseTo(-0.173 * CM, 2);
  });

  const sectBytes = loadPublic('lo-odt-contextual-sections.odt');
  const itSect = sectBytes === undefined ? it.skip : it;
  itSect('keeps contextual spacing collapsed between consecutive same-style section paragraphs', () => {
    const doc = parseOdt(sectBytes!) as FlowDocumentIR;
    validateDocumentIR(doc);
    const paras = paragraphs(doc);
    expect(paras[0]?.style.spaceAfterPt).toBe(0);
    expect(paras[1]?.style.spaceBeforePt).toBe(0);
    expect(doc.sections[0]?.blocks.filter((b) => b.kind === 'paragraph').length).toBeGreaterThan(2);
  });
});
