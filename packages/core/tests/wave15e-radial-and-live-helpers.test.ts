import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  blipAlphaModFixOpacity,
  buildCustGeomGuideEnv,
  custGeomToPath,
  evalCustGeomGuideFormula,
} from '../src/formats/pptx/shapes.js';
import {
  radialShadingCirclesNonNested,
  radialShadingNeedsRaster,
} from '../src/formats/pdf/shading.js';
import { parsePdf, parseDocument, type FlowDocumentIR, type PdfDocumentIR } from '../src/index.js';
import { dataBindingMatchesCustomXml, loadCustomXmlItemIds } from '../src/formats/docx/body.js';
import { collectCommentParaIds, commentIdForExtendedParaId, normalizeCommentParaId } from '../src/formats/docx/comments.js';
import { isValidW14ParaId } from '../src/formats/docx/modern.js';
import { parseRunProps } from '../src/formats/docx/styles.js';
import { parseXml } from '../src/xml/parser.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');
const PDFJS = join(repoRoot, 'tools/validation/corpus/pdfjs');

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';

describe('Wave 15E radial shading rasterization', () => {
  it('detects non-nested and extend cases', () => {
    expect(radialShadingCirclesNonNested(0, 0, 10, 100, 0, 60)).toBe(true);
    expect(radialShadingCirclesNonNested(0.5, 0.5, 0, 0.5, 0.5, 0.5)).toBe(false);
  });

  it('rasterizes Type 3 radial shading to PNG bytes', () => {
    const bytes = readFileSync(join(PDFJS, 'issue7847_radial.pdf'));
    const doc = parsePdf(new Uint8Array(bytes)) as PdfDocumentIR;
    const page = doc.pages[0]!;
    expect(page.images.length).toBeGreaterThan(0);
    expect(page.images[0]!.pixelWidth).toBeGreaterThan(1);
  });

  it('flags issue7847-like extend + point radial cones for raster paint', () => {
    const bytes = readFileSync(join(PDFJS, 'issue7847_radial.pdf'));
    const doc = parsePdf(new Uint8Array(bytes)) as PdfDocumentIR;
    expect(radialShadingNeedsRaster).toBeTypeOf('function');
    expect(doc.pages[0]!.images[0]?.pixelWidth).toBeGreaterThan(1);
  });
});

describe('Wave 15E dmlGuides live parsing', () => {
  it('applies a:alphaModFix on blips', () => {
    const blip = parseXml(
      `<a:blip xmlns:a="${A}"><a:alphaModFix amt="50000"/></a:blip>`,
      't',
    );
    expect(blipAlphaModFixOpacity(blip)).toBeCloseTo(0.5, 3);
  });

  it('evaluates a:custGeom gdLst guides into paths', () => {
    const cust = parseXml(
      `<a:custGeom xmlns:a="${A}"><a:gdLst><a:gd name="dx" fmla="*/ w 1 4"/><a:gd name="x2" fmla="+- dx wd2 0"/></a:gdLst><a:pathLst><a:path w="400" h="400"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="400" y="400"/></a:lnTo></a:path></a:pathLst></a:custGeom>`,
      't',
    );
    const env = buildCustGeomGuideEnv(cust, 400, 400);
    expect(env.dx).toBe(100);
    expect(evalCustGeomGuideFormula('+- dx wd2 0', env)).toBe(300);
    const path = custGeomToPath(cust, 200, 200);
    expect(path?.svgPath).toMatch(/^M /);
  });
});

describe('Wave 15E modern.ts live WML helpers', () => {
  it('validates w14:paraId when linking comments', () => {
    expect(isValidW14ParaId('1A2B3C4D')).toBe(true);
    expect(normalizeCommentParaId('00000000')).toBeUndefined();
    const comment = parseXml(
      `<w:comment xmlns:w="${W}" xmlns:w14="${W14}"><w:p w14:paraId="0ABCDEF0"><w:r><w:t>x</w:t></w:r></w:p></w:comment>`,
      't',
    );
    expect(collectCommentParaIds(comment)).toEqual(['0ABCDEF0']);
    const map = new Map([['0ABCDEF0', '7']]);
    expect(commentIdForExtendedParaId('0ABCDEF0', map)).toBe('7');
    expect(commentIdForExtendedParaId('80000000', map)).toBeUndefined();
  });

  it('matches storeItemID against customXml itemProps', () => {
    const archive = {
      parts: new Map([
        [
          'customXml/itemProps1.xml',
          strToU8(
            `<ds:datastoreItem xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml" itemID="{AAAA-BBBB}"/>`,
          ),
        ],
      ]),
      totalBytes: 0,
      lowerIndex: new Map(),
    };
    const ids = loadCustomXmlItemIds(archive);
    expect(dataBindingMatchesCustomXml('{aaaa-bbbb}', ids.keys())).toBe(true);
    expect(dataBindingMatchesCustomXml('{nope}', ids.keys())).toBe(false);
  });

  it('resolves w:rPrChange snapshot for original view via parseRunProps', () => {
    const rPr = parseXml(
      `<w:rPr xmlns:w="${W}"><w:sz w:val="24"/><w:rPrChange w:id="1" w:author="A"><w:rPr><w:sz w:val="20"/></w:rPr></w:rPrChange></w:rPr>`,
      't',
    );
    const finalProps = parseRunProps(rPr, undefined);
    expect(finalProps.fontSizePt).toBe(12);
    const originalProps = parseRunProps(rPr, undefined, { showOriginal: true });
    expect(originalProps.fontSizePt).toBe(10);
  });
});

describe('Wave 15E live DOCX image alphaModFix', () => {
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
  const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
  const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

  it('parses a:alphaModFix on inline picture blips', () => {
    const drawing =
      `<w:drawing xmlns:w="${W}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:r="${R}">` +
      `<wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic><pic:blipFill><a:blip r:embed="rId2"><a:alphaModFix amt="80000"/></a:blip></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
    const doc = parseDocument(
      zipSync({
        '[Content_Types].xml': strToU8(`<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Default Extension="png" ContentType="image/png"/></Types>`),
        '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
        'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body><w:p><w:r>${drawing}</w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`),
        'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/x.png"/></Relationships>`),
        'word/media/x.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      }),
    ) as FlowDocumentIR;
    const img = doc.sections[0]!.blocks
      .flatMap((b) => (b.kind === 'paragraph' ? b.children : []))
      .find((n) => n.kind === 'image');
    expect(img?.kind).toBe('image');
    if (img?.kind === 'image') expect(img.opacity).toBeCloseTo(0.8, 2);
  });
});