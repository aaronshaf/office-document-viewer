import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseChartPart } from '../src/formats/docx/chart.js';
import {
  DML_CHART16_EXT_NAMESPACES,
  indexForUniqueId,
  isChart16ExtNamespace,
  isChartNaError,
  parseBooleanFalse,
  parseChart16Extensions,
  parseChartUniqueId,
  pivotExpandCollapseButtonsVisible,
} from '../src/formats/docx/chartExtensions.js';
import { parseDocx } from '../src/formats/docx/index.js';
import {
  canvasAcceptsChild,
  collectWordprocessingShapes,
  DEFAULT_WP14_PAGE,
  editIdAfterObjectChange,
  groupAcceptsChild,
  isWmlDrawExtNamespace,
  parseStEditId,
  parseWordprocessingCanvas,
  parseWordprocessingGroup,
  parseWordprocessingShape,
  parseWp14AnchorExtensions,
  resolveGroupChildProperty,
  resolveLinkedTextBoxChain,
  resolveWp14PctOffsetFraction,
  resolveWp14RelativeSizePt,
  shapeAcceptsDrawingChild,
  ST_SIZE_REL_FROM_H,
  ST_SIZE_REL_FROM_V,
  WML_DRAW_EXT_NAMESPACES,
} from '../src/formats/docx/drawingCanvas.js';
import type { ChartNode, FlowDocumentIR, ImageNode, InlineNode, ParagraphBlock } from '../src/ir/types.js';
import { NS } from '../src/xml/namespaces.js';
import { parseXml } from '../src/xml/parser.js';

const W = NS.w;
const A = NS.a;
const R = NS.r;
const WP = NS.wp;
const PIC = NS.pic;
const C = NS.c;
const WPS = NS.wps;
const WPG = NS.wpg;
const WPC = NS.wpc;
const WP14 = NS.wp14;
const W14 = NS.w14;
const C16 = NS.c16;
const C16AC = NS.c16ac;
const C16R2 = NS.c16r2;
const C16R3 = NS.c16r3;
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const DOC_NS = [
  `xmlns:w="${W}"`,
  `xmlns:r="${R}"`,
  `xmlns:a="${A}"`,
  `xmlns:wp="${WP}"`,
  `xmlns:pic="${PIC}"`,
  `xmlns:wps="${WPS}"`,
  `xmlns:wpg="${WPG}"`,
  `xmlns:wpc="${WPC}"`,
  `xmlns:wp14="${WP14}"`,
  `xmlns:w14="${W14}"`,
  `xmlns:c="${C}"`,
].join(' ');

interface DocxParts {
  readonly body: string;
  readonly extra?: Record<string, Uint8Array>;
  readonly extraRels?: string;
  readonly extraOverrides?: string;
}

function makeDocx(parts: DocxParts): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${parts.extraOverrides ?? ''}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${RT}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(`${XML}<w:document ${DOC_NS}><w:body>${parts.body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(
      `${XML}<Relationships xmlns="${REL}">${parts.extraRels ?? ''}</Relationships>`,
    ),
    ...(parts.extra ?? {}),
  });
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph'));
}

function inlines(doc: FlowDocumentIR): InlineNode[] {
  return paragraphs(doc).flatMap((p) => p.children);
}

function images(doc: FlowDocumentIR): ImageNode[] {
  return inlines(doc).filter((n): n is ImageNode => n.kind === 'image');
}

function charts(doc: FlowDocumentIR): ChartNode[] {
  return inlines(doc).filter((n): n is ChartNode => n.kind === 'chart');
}

function assetText(doc: FlowDocumentIR, id: string): string {
  return new TextDecoder().decode(doc.assets[id]?.bytes ?? new Uint8Array());
}

const spPrRect = (fill: string, cx = '914400', cy = '914400'): string =>
  `<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></wps:spPr>`;

function wspXml(inner: string, attrs = ''): string {
  return `<wps:wsp xmlns:wps="${WPS}" xmlns:a="${A}" xmlns:w="${W}" ${attrs}>${inner}</wps:wsp>`;
}

const CHART_NS = `xmlns:c="${C}" xmlns:a="${A}" xmlns:r="${R}" xmlns:c16="${C16}" xmlns:c16ac="${C16AC}" xmlns:c16r2="${C16R2}" xmlns:c16r3="${C16R3}"`;

function chartSpace(plot: string, extra = ''): string {
  return `${XML}<c:chartSpace ${CHART_NS}><c:chart><c:plotArea>${plot}</c:plotArea></c:chart>${extra}</c:chartSpace>`;
}

function ser(cats: string, vals: string, extra = ''): string {
  return `<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>S</c:v></c:tx><c:cat>${cats}</c:cat><c:val>${vals}</c:val>${extra}</c:ser>`;
}

function strLit(vals: readonly string[]): string {
  return `<c:strLit><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:strLit>`;
}

function numLit(vals: readonly (number | string)[]): string {
  return `<c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numLit>`;
}

describe('Wave 26B: wml.drawExt + dml.chart16Ext', () => {
  it('wml.drawExt.namespaces: registers wps/wpg/wpc/wp14 under schemas.microsoft.com', () => {
    expect(WML_DRAW_EXT_NAMESPACES.wps).toBe(NS.wps);
    expect(WML_DRAW_EXT_NAMESPACES.wpg).toBe(NS.wpg);
    expect(WML_DRAW_EXT_NAMESPACES.wpc).toBe(NS.wpc);
    expect(WML_DRAW_EXT_NAMESPACES.wp14).toBe(NS.wp14);
    expect(NS.wps).toContain('schemas.microsoft.com');
    expect(NS.wps).toContain('office/word/2010/wordprocessingShape');
    expect(NS.wpg).toContain('office/word/2010/wordprocessingGroup');
    expect(NS.wpc).toContain('office/word/2010/wordprocessingCanvas');
    expect(NS.wp14).toContain('office/word/2010/wordprocessingDrawing');
    expect(isWmlDrawExtNamespace(NS.wps)).toBe(true);
    expect(isWmlDrawExtNamespace(NS.a)).toBe(false);
  });

  it('wml.drawExt.wspElement: parses wps:wsp as CT_WordprocessingShape', () => {
    const el = parseXml(wspXml(`${spPrRect('00FF00')}<wps:cNvSpPr/><wps:bodyPr/>`));
    const shape = parseWordprocessingShape(el);
    expect(shape.element.localName).toBe('wsp');
    expect(shape.isConnector).toBe(false);
    expect(shape.malformed).toBe(false);
    expect(shape.spPr).toBeDefined();
  });

  it('wml.drawExt.wspContentModel: cNvSpPr vs cNvCnPr, required spPr/bodyPr, txbx xor linkedTxbx', () => {
    const connector = parseWordprocessingShape(
      parseXml(wspXml(`<wps:cNvPr id="2" name="c"/><wps:cNvCnPr/>${spPrRect('0000FF')}<wps:bodyPr/>`)),
    );
    expect(connector.isConnector).toBe(true);
    expect(connector.cNvPrPresent).toBe(true);
    expect(connector.cNvPr?.name).toBe('c');
    const missing = parseWordprocessingShape(parseXml(wspXml('<wps:cNvSpPr/>')));
    expect(missing.malformed).toBe(true);
    const bothText = parseWordprocessingShape(
      parseXml(
        wspXml(
          `${spPrRect('AAAAAA')}<wps:txbx id="1"><w:txbxContent><w:p/></w:txbxContent></wps:txbx><wps:linkedTxbx id="1" seq="2"/><wps:bodyPr/>`,
        ),
      ),
    );
    expect(bothText.txbx).toBeDefined();
    expect(bothText.linkedTxbx).toBeDefined();
  });

  it('wml.drawExt.wspNormalEastAsianFlow: overrides bodyPr/@vert with tbV', () => {
    const off = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('111111')}<wps:bodyPr vert="horz"/>`)),
    );
    expect(off.normalEastAsianFlow).toBe(false);
    expect(off.effectiveVert).toBe('horz');
    const on = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('111111')}<wps:bodyPr vert="horz"/>`, 'normalEastAsianFlow="1"')),
    );
    expect(on.normalEastAsianFlow).toBe(true);
    expect(on.effectiveVert).toBe('tbV');
    expect(on.bodyPrVert).toBe('horz');
  });

  it('wml.drawExt.txbxInfo: id defaults to 0 and reads w:txbxContent', () => {
    const shape = parseWordprocessingShape(
      parseXml(
        wspXml(
          `${spPrRect('222222')}<wps:txbx><w:txbxContent><w:p><w:r><w:t>hello</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/>`,
        ),
      ),
    );
    expect(shape.txbx?.id).toBe(0);
    expect(shape.txbx?.content).toBeDefined();
    const numbered = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('222222')}<wps:txbx id="7"><w:txbxContent/></wps:txbx><wps:bodyPr/>`)),
    );
    expect(numbered.txbx?.id).toBe(7);
  });

  it('wml.drawExt.linkedTxbxInfo: requires id and seq > 0; carries no text of its own', () => {
    const linked = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('333333')}<wps:linkedTxbx id="3" seq="2"/><wps:bodyPr/>`)),
    );
    expect(linked.linkedTxbx).toEqual({ id: 3, seq: 2 });
    expect(linked.txbx).toBeUndefined();
    const badSeq = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('333333')}<wps:linkedTxbx id="3" seq="0"/><wps:bodyPr/>`)),
    );
    expect(badSeq.linkedTxbx).toBeUndefined();
  });

  it('wml.drawExt.textboxStoryOrdering: head holds txbx; later frames linkedTxbx by (id, seq)', () => {
    const head = parseWordprocessingShape(
      parseXml(wspXml(`${spPrRect('444444')}<wps:txbx id="9"><w:txbxContent/></wps:txbx><wps:bodyPr/>`)),
    );
    const a = parseWordprocessingShape(parseXml(wspXml(`${spPrRect('444444')}<wps:linkedTxbx id="9" seq="3"/><wps:bodyPr/>`)));
    const b = parseWordprocessingShape(parseXml(wspXml(`${spPrRect('444444')}<wps:linkedTxbx id="9" seq="1"/><wps:bodyPr/>`)));
    const orphan = parseWordprocessingShape(parseXml(wspXml(`${spPrRect('444444')}<wps:linkedTxbx id="8" seq="1"/><wps:bodyPr/>`)));
    const stories = resolveLinkedTextBoxChain([a, head, b, orphan]);
    expect(stories).toHaveLength(2);
    expect(stories[0]?.id).toBe(8);
    expect(stories[0]?.head).toBeUndefined();
    expect(stories[0]?.frames).toHaveLength(1);
    expect(stories[1]?.id).toBe(9);
    expect(stories[1]?.head).toBe(head);
    expect(stories[1]?.frames.map((f) => f.linkedTxbx?.seq)).toEqual([1, 3]);
  });

  it('wml.drawExt.wgpContentModel: cNvGrpSpPr, grpSpPr, recursive children', () => {
    const xml = `<wpg:wgp xmlns:wpg="${WPG}" xmlns:wps="${WPS}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:w14="${W14}" xmlns:r="${R}">
      <wpg:cNvGrpSpPr/>
      <wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="100" cy="100"/></a:xfrm></wpg:grpSpPr>
      <wps:wsp><wps:cNvSpPr/>${spPrRect('010101')}<wps:bodyPr/></wps:wsp>
      <wpg:grpSp>
        <wpg:cNvGrpSpPr/>
        <wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="50" cy="50"/></a:xfrm></wpg:grpSpPr>
      </wpg:grpSp>
      <wpg:graphicFrame>
        <wpg:cNvPr id="4" name="gf"/>
        <wpg:cNvFrPr/>
        <wpg:xfrm><a:off x="0" y="0"/><a:ext cx="10" cy="10"/></wpg:xfrm>
        <a:graphic><a:graphicData uri="${PIC}"/></a:graphic>
      </wpg:graphicFrame>
      <pic:pic><pic:nvPicPr><pic:cNvPr id="5" name="p"/></pic:nvPicPr><pic:blipFill/><pic:spPr/></pic:pic>
      <w14:contentPart r:id="rInk"/>
    </wpg:wgp>`;
    const group = parseWordprocessingGroup(parseXml(xml));
    expect(group.malformed).toBe(false);
    expect(group.children.map((c) => c.kind)).toEqual(['shape', 'group', 'graphicFrame', 'picture', 'contentPart']);
  });

  it('wml.drawExt.wgpPropertyPrecedence: child property wins over grpSpPr', () => {
    expect(resolveGroupChildProperty('#ff0000', '#0000ff')).toBe('#ff0000');
    expect(resolveGroupChildProperty(undefined, '#0000ff')).toBe('#0000ff');
    expect(resolveGroupChildProperty(undefined, undefined)).toBeUndefined();
  });

  it('wml.drawExt.graphicFrameInGroup: cNvPr, cNvFrPr, xfrm, a:graphic', () => {
    const xml = `<wpg:wgp xmlns:wpg="${WPG}" xmlns:a="${A}">
      <wpg:cNvGrpSpPr/><wpg:grpSpPr/>
      <wpg:graphicFrame>
        <wpg:cNvPr id="9" name="chartFrame"/>
        <wpg:cNvFrPr/>
        <wpg:xfrm><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></wpg:xfrm>
        <a:graphic><a:graphicData uri="${C}"/></a:graphic>
      </wpg:graphicFrame>
    </wpg:wgp>`;
    const frame = parseWordprocessingGroup(parseXml(xml)).children.find((c) => c.kind === 'graphicFrame');
    expect(frame?.kind).toBe('graphicFrame');
    if (frame?.kind !== 'graphicFrame') throw new Error('expected frame');
    expect(frame.frame.cNvPr?.name).toBe('chartFrame');
    expect(frame.frame.cNvFrPr).toBeDefined();
    expect(frame.frame.xfrm).toBeDefined();
    expect(frame.frame.graphic).toBeDefined();
  });

  it('wml.drawExt.wpcContentModel: bg, whole, then children in order', () => {
    const xml = `<wpc:wpc xmlns:wpc="${WPC}" xmlns:wps="${WPS}" xmlns:wpg="${WPG}" xmlns:a="${A}" xmlns:pic="${PIC}">
      <wpc:bg><a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill></wpc:bg>
      <wpc:whole><a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wpc:whole>
      <wps:wsp><wps:cNvSpPr/>${spPrRect('ABCDEF')}<wps:bodyPr/></wps:wsp>
      <pic:pic><pic:spPr/></pic:pic>
      <wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr/></wpg:wgp>
    </wpc:wpc>`;
    const canvas = parseWordprocessingCanvas(parseXml(xml));
    expect(canvas.bg).toBeDefined();
    expect(canvas.whole).toBeDefined();
    expect(canvas.children.map((c) => c.kind)).toEqual(['shape', 'picture', 'group']);
  });

  it('wml.drawExt.containmentMatrix: canvas/group/shape nesting rules', () => {
    expect(canvasAcceptsChild('shape')).toBe(true);
    expect(canvasAcceptsChild('picture')).toBe(true);
    expect(canvasAcceptsChild('contentPart')).toBe(true);
    expect(canvasAcceptsChild('group')).toBe(true);
    expect(canvasAcceptsChild('graphicFrame')).toBe(true);
    expect(groupAcceptsChild('shape')).toBe(true);
    expect(groupAcceptsChild('group')).toBe(true);
    expect(shapeAcceptsDrawingChild()).toBe(false);
    const nestedCanvas = parseWordprocessingGroup(
      parseXml(
        `<wpg:wgp xmlns:wpg="${WPG}" xmlns:wpc="${WPC}"><wpg:cNvGrpSpPr/><wpg:grpSpPr/><wpc:wpc/></wpg:wgp>`,
      ),
    );
    expect(nestedCanvas.children).toEqual([]);
  });

  it('wml.drawExt.wp14PctOffsets: ST_Percentage in 1/1000th percent', () => {
    const anchor = parseXml(
      `<wp:anchor xmlns:wp="${WP}" xmlns:wp14="${WP14}">
        <wp:positionH relativeFrom="page"><wp14:pctPosHOffset>45500</wp14:pctPosHOffset></wp:positionH>
        <wp:positionV relativeFrom="page"><wp14:pctPosVOffset>69000</wp14:pctPosVOffset></wp:positionV>
      </wp:anchor>`,
    );
    const ext = parseWp14AnchorExtensions(anchor);
    expect(ext.pctPosHOffset).toBe(45500);
    expect(ext.pctPosVOffset).toBe(69000);
    expect(resolveWp14PctOffsetFraction(45500)).toBeCloseTo(0.455);
    expect(resolveWp14PctOffsetFraction('69000')).toBeCloseTo(0.69);
  });

  it('wml.drawExt.wp14SizeRelContainers: sizeRelH/sizeRelV with relativeFrom and pctWidth/pctHeight', () => {
    const anchor = parseXml(
      `<wp:anchor xmlns:wp="${WP}" xmlns:wp14="${WP14}">
        <wp14:sizeRelH relativeFrom="page"><wp14:pctWidth>50000</wp14:pctWidth></wp14:sizeRelH>
        <wp14:sizeRelV relativeFrom="margin"><wp14:pctHeight>25000</wp14:pctHeight></wp14:sizeRelV>
      </wp:anchor>`,
    );
    const ext = parseWp14AnchorExtensions(anchor);
    expect(ext.sizeRelH).toEqual({ relativeFrom: 'page', pctWidth: 50000 });
    expect(ext.sizeRelV).toEqual({ relativeFrom: 'margin', pctHeight: 25000 });
    expect(resolveWp14RelativeSizePt(50000, 'page', 'H')).toBeCloseTo(DEFAULT_WP14_PAGE.widthPt * 0.5);
    expect(resolveWp14RelativeSizePt(25000, 'margin', 'V')).toBeCloseTo(
      (DEFAULT_WP14_PAGE.heightPt - DEFAULT_WP14_PAGE.marginsPt.top - DEFAULT_WP14_PAGE.marginsPt.bottom) * 0.25,
    );
  });

  it('wml.drawExt.wp14SizeRelFromEnums: ST_SizeRelFromH vs ST_SizeRelFromV', () => {
    expect([...ST_SIZE_REL_FROM_H]).toEqual(['margin', 'page', 'leftMargin', 'rightMargin', 'insideMargin', 'outsideMargin']);
    expect([...ST_SIZE_REL_FROM_V]).toEqual(['margin', 'page', 'topMargin', 'bottomMargin', 'insideMargin', 'outsideMargin']);
    expect(resolveWp14RelativeSizePt(100000, 'leftMargin', 'H')).toBe(DEFAULT_WP14_PAGE.marginsPt.left);
    expect(resolveWp14RelativeSizePt(100000, 'topMargin', 'V')).toBe(DEFAULT_WP14_PAGE.marginsPt.top);
    expect(resolveWp14RelativeSizePt(100000, 'rightMargin', 'H')).toBe(DEFAULT_WP14_PAGE.marginsPt.right);
    expect(resolveWp14RelativeSizePt(100000, 'bottomMargin', 'V')).toBe(DEFAULT_WP14_PAGE.marginsPt.bottom);
  });

  it('wml.drawExt.wp14EditIdType: ST_EditId is 8 hex digits in (0, 0x80000000)', () => {
    expect(parseStEditId('7F8A3B21')).toBe('7F8A3B21');
    expect(parseStEditId('00000000')).toBeUndefined();
    expect(parseStEditId('80000000')).toBeUndefined();
    expect(parseStEditId('ffffffff')).toBeUndefined();
    expect(parseStEditId('abc')).toBeUndefined();
    const el = parseXml(`<wp:anchor xmlns:wp="${WP}" xmlns:wp14="${WP14}" wp14:anchorId="11223344" wp14:editId="00AABBCC"/>`);
    const ext = parseWp14AnchorExtensions(el);
    expect(ext.anchorId).toBe('11223344');
    expect(ext.editId).toBe('00AABBCC');
  });

  it('wml.drawExt.wp14EditIdRule: drop editId after non-text object edits; txbxContent-only keeps it', () => {
    expect(editIdAfterObjectChange('11223344', false, false)).toBe('11223344');
    expect(editIdAfterObjectChange('11223344', true, true)).toBe('11223344');
    expect(editIdAfterObjectChange('11223344', true, false)).toBeUndefined();
  });

  it('wml.drawExt.viewerChecklist: canvas ZIP parse paints bg + child shape instead of dropping wpc:wpc', () => {
    const drawing = `<w:p><w:r><w:drawing>
      <wp:inline>
        <wp:extent cx="1828800" cy="1828800"/>
        <wp:docPr id="1" name="Canvas"/>
        <a:graphic><a:graphicData uri="${WPC}">
          <wpc:wpc>
            <wpc:bg><a:solidFill><a:srgbClr val="FFEE00"/></a:solidFill></wpc:bg>
            <wps:wsp><wps:cNvSpPr/>${spPrRect('00AA00')}<wps:bodyPr/></wps:wsp>
            <wpg:wgp>
              <wpg:cNvGrpSpPr/>
              <wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="457200"/></a:xfrm></wpg:grpSpPr>
              <wps:wsp><wps:cNvSpPr/>${spPrRect('0000FF', '457200', '457200')}<wps:bodyPr/></wps:wsp>
            </wpg:wgp>
          </wpc:wpc>
        </a:graphicData></a:graphic>
      </wp:inline>
    </w:drawing></w:r></w:p>`;
    const doc = parseDocx(makeDocx({ body: drawing }));
    expect(doc.diagnostics.filter((d) => d.code === 'UNSUPPORTED_DRAWING')).toEqual([]);
    const img = images(doc)[0];
    expect(img).toBeDefined();
    const svg = assetText(doc, img!.assetId);
    expect(svg.toLowerCase()).toContain('#ffee00');
    expect(svg).toContain('<svg');
    expect(img!.widthPt).toBeGreaterThan(0);
    const shapes = collectWordprocessingShapes(
      parseWordprocessingCanvas(
        parseXml(
          `<wpc:wpc xmlns:wpc="${WPC}" xmlns:wps="${WPS}" xmlns:a="${A}"><wps:wsp><wps:cNvSpPr/>${spPrRect('00AA00')}<wps:bodyPr/></wps:wsp></wpc:wpc>`,
        ),
      ),
    );
    expect(shapes).toHaveLength(1);
  });

  it('dml.chart16Ext.namespaces: registers c16/c16ac/c16r2/c16r3', () => {
    expect(DML_CHART16_EXT_NAMESPACES.c16).toBe(NS.c16);
    expect(DML_CHART16_EXT_NAMESPACES.c16ac).toBe(NS.c16ac);
    expect(DML_CHART16_EXT_NAMESPACES.c16r2).toBe(NS.c16r2);
    expect(DML_CHART16_EXT_NAMESPACES.c16r3).toBe(NS.c16r3);
    expect(NS.c16).toContain('office/drawing/2014/chart');
    expect(NS.c16ac).toContain('office/drawing/2014/chart/ac');
    expect(NS.c16r2).toContain('office/drawing/2015/06/chart');
    expect(NS.c16r3).toContain('office/drawing/2017/03/chart');
    expect(isChart16ExtNamespace(NS.c16r3)).toBe(true);
    expect(isChart16ExtNamespace(NS.c)).toBe(false);
  });

  it('dml.chart16Ext.categoryFilterExceptionsContainer: one or more exception entries', () => {
    const xml = parseXml(
      `<c:ser xmlns:c="${C}" xmlns:c16="${C16}"><c16:categoryFilterExceptions>
        <c16:categoryFilterException><c16:uniqueId val="{AAA}"/></c16:categoryFilterException>
        <c16:categoryFilterException><c16:uniqueId val="{BBB}"/></c16:categoryFilterException>
      </c16:categoryFilterExceptions></c:ser>`,
    );
    const ext = parseChart16Extensions(xml);
    expect(ext.categoryFilterExceptions).toHaveLength(2);
    expect(ext.categoryFilterExceptions.map((e) => e.uniqueId)).toEqual(['{AAA}', '{BBB}']);
  });

  it('dml.chart16Ext.categoryFilterExceptionContent: uniqueId then optional overrides', () => {
    const xml = parseXml(
      `<c16:categoryFilterException xmlns:c16="${C16}" xmlns:c="${C}" xmlns:a="${A}">
        <c16:uniqueId val="{GUID-1}"/>
        <c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>
        <c:explosion val="12"/>
        <c:invertIfNegative val="1"/>
        <c:bubble3D val="0"/>
        <c:marker><c:symbol val="diamond"/></c:marker>
        <c:dLbl><c:idx val="1"/></c:dLbl>
      </c16:categoryFilterException>`,
    );
    const ex = parseChart16Extensions(xml).categoryFilterExceptions[0];
    expect(ex?.uniqueId).toBe('{GUID-1}');
    expect(ex?.spPr).toBeDefined();
    expect(ex?.explosion).toBe(12);
    expect(ex?.invertIfNegative).toBe(true);
    expect(ex?.bubble3D).toBe(false);
    expect(ex?.markerSymbol).toBe('diamond');
    expect(ex?.dLbl).toBeDefined();
  });

  it('dml.chart16Ext.categoryFilterReusedTypes: explosion/marker/dLbl/spPr reuse core chart types', () => {
    const xml = parseXml(
      `<c16:categoryFilterException xmlns:c16="${C16}" xmlns:c="${C}" xmlns:a="${A}">
        <c16:uniqueId val="x"/>
        <c:spPr/><c:explosion val="3"/><c:marker/><c:dLbl/>
      </c16:categoryFilterException>`,
    );
    const ex = parseChart16Extensions(xml).categoryFilterExceptions[0];
    expect(ex?.spPr?.localName).toBe('spPr');
    expect(ex?.marker?.localName).toBe('marker');
    expect(ex?.dLbl?.localName).toBe('dLbl');
    expect(ex?.explosion).toBe(3);
  });

  it('dml.chart16Ext.categoryFilterBehavior: match by uniqueId GUID, not index', () => {
    const map = new Map<number, string>([
      [0, '{ONE}'],
      [2, '{TWO}'],
    ]);
    expect(indexForUniqueId(map, '{TWO}')).toBe(2);
    expect(indexForUniqueId(map, '{two}')).toBeUndefined();
    expect(indexForUniqueId(map, '{MISSING}')).toBeUndefined();
  });

  it('dml.chart16Ext.dataPointUniqueIdMap: ptidx → uniqueID dictionary', () => {
    const xml = parseXml(
      `<c:ser xmlns:c="${C}" xmlns:c16="${C16}">
        <c16:datapointuniqueidmap>
          <c16:ptentry><c16:ptidx val="0"/><c16:uniqueID val="{A}"/></c16:ptentry>
          <c16:ptentry><c16:ptidx val="4"/><c16:uniqueID val="{B}"/></c16:ptentry>
        </c16:datapointuniqueidmap>
      </c:ser>`,
    );
    const ext = parseChart16Extensions(xml);
    expect([...ext.dataPointUniqueIdMap.entries()]).toEqual([
      [0, '{A}'],
      [4, '{B}'],
    ]);
  });

  it('dml.chart16Ext.chartUniqueId: opaque val string, no case-fold', () => {
    const el = parseXml(`<c16:uniqueId xmlns:c16="${C16}" val="{AbCd}"/>`);
    expect(parseChartUniqueId(el)).toBe('{AbCd}');
    const series = parseXml(`<c:ser xmlns:c="${C}" xmlns:c16="${C16}"><c16:uniqueId val="keep-ME"/></c:ser>`);
    expect(parseChart16Extensions(series).uniqueId).toBe('keep-ME');
  });

  it('dml.chart16Ext.booleanFalseType: absent val is false; 0/1/true/false accepted', () => {
    expect(parseBooleanFalse(undefined)).toBe(false);
    expect(parseBooleanFalse(parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}"/>`))).toBe(false);
    expect(parseBooleanFalse(parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}" val="1"/>`))).toBe(true);
    expect(parseBooleanFalse(parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}" val="true"/>`))).toBe(true);
    expect(parseBooleanFalse(parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}" val="0"/>`))).toBe(false);
    expect(parseBooleanFalse(parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}" val="false"/>`))).toBe(false);
  });

  it('dml.chart16Ext.booleanFalseNameReuse: 2014 and 2017 CT_BooleanFalse dispatch by namespace', () => {
    const c16 = parseXml(`<c16:showExpandCollapseFieldButtons xmlns:c16="${C16}" val="1"/>`);
    const c16r3 = parseXml(`<c16r3:dispNaAsBlank xmlns:c16r3="${C16R3}" val="1"/>`);
    expect(c16.ns).toBe(NS.c16);
    expect(c16r3.ns).toBe(NS.c16r3);
    expect(c16.localName).not.toBe(c16r3.localName);
    expect(parseBooleanFalse(c16)).toBe(true);
    expect(parseBooleanFalse(c16r3)).toBe(true);
  });

  it('dml.chart16Ext.pivotOptions16: buttons only with pivotSource and dropZonesVisible', () => {
    const on = parseXml(
      `<c:chartSpace xmlns:c="${C}" xmlns:c16="${C16}">
        <c:pivotSource><c:name>p</c:name></c:pivotSource>
        <c:chart><c:plotArea><c:dropZonesVisible val="1"/></c:plotArea></c:chart>
        <c16:pivotOptions16><c16:showExpandCollapseFieldButtons val="1"/></c16:pivotOptions16>
      </c:chartSpace>`,
    );
    const ext = parseChart16Extensions(on);
    expect(ext.pivotOptions16?.showExpandCollapseFieldButtons).toBe(true);
    expect(ext.hasPivotSource).toBe(true);
    expect(ext.dropZonesVisible).toBe(true);
    expect(pivotExpandCollapseButtonsVisible(ext)).toBe(true);
    const plain = parseChart16Extensions(
      parseXml(`<c:chartSpace xmlns:c="${C}" xmlns:c16="${C16}"><c16:pivotOptions16><c16:showExpandCollapseFieldButtons val="1"/></c16:pivotOptions16></c:chartSpace>`),
    );
    expect(pivotExpandCollapseButtonsVisible(plain)).toBe(false);
  });

  it('dml.chart16Ext.filteredLiteralCaches: literalDataChart plus filtered num/str/multi caches and datalist', () => {
    const xml = parseXml(
      `<c:chartSpace xmlns:c="${C}" xmlns:c16="${C16}">
        <c16:literalDataChart val="1"/>
        <c16:numFilteredLiteralCache><c:numCache><c:pt idx="0"><c:v>9</c:v></c:pt></c:numCache></c16:numFilteredLiteralCache>
        <c16:strFilteredLiteralCache><c:strCache><c:pt idx="0"><c:v>hid</c:v></c:pt></c:strCache></c16:strFilteredLiteralCache>
        <c16:multiLvlStrFilteredLiteralCache><c:multiLvlStrCache><c:lvl/></c:multiLvlStrCache></c16:multiLvlStrFilteredLiteralCache>
        <c16:datalist>
          <c16:numDim type="val"><c16:pt idx="0" v="1"/><c16:pt idx="1" v="2"/></c16:numDim>
          <c16:strDim type="cat"><c16:pt idx="0" v="A"/></c16:strDim>
        </c16:datalist>
      </c:chartSpace>`,
    );
    const ext = parseChart16Extensions(xml);
    expect(ext.literalDataChart).toBe(true);
    expect(ext.filteredNumCache).toBeDefined();
    expect(ext.filteredStrCache).toBeDefined();
    expect(ext.filteredMultiLvlStrCache).toBeDefined();
    expect(ext.datalist?.numDims[0]?.values).toEqual([1, 2]);
    expect(ext.datalist?.strDims[0]?.values).toEqual(['A']);
  });

  it('dml.chart16Ext.multiLvlStrLit: fallback when multiLvlStrRef cache is missing', () => {
    const xml = chartSpace(
      `<c:barChart><c:barDir val="col"/>${ser(
        `<c:multiLvlStrRef><c:f>Sheet1!$A$1</c:f></c:multiLvlStrRef>
         <c:extLst><c:ext><c16ac:multiLvlStrLit>
           <c:lvl><c:pt idx="0"><c:v>LeafA</c:v></c:pt><c:pt idx="1"><c:v>LeafB</c:v></c:pt></c:lvl>
         </c16ac:multiLvlStrLit></c:ext></c:extLst>`,
        numLit([10, 20]),
      )}</c:barChart>`,
    );
    const node = parseChartPart(xml, undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['LeafA', 'LeafB']);
  });

  it('dml.chart16Ext.formatcode2: prefers c16r2:formatCode2 over c:formatCode', () => {
    const xml = `${XML}<c:chartSpace ${CHART_NS}>
      <c:chart><c:plotArea>
        <c:barChart><c:barDir val="col"/>${ser(strLit(['a', 'b']), numLit([1, 2]))}</c:barChart>
        <c:valAx><c:axId val="1"/><c:numFmt formatCode="General"/></c:valAx>
      </c:plotArea></c:chart>
      <c:extLst><c:ext><c16r2:formatCode2>0.00%</c16r2:formatCode2></c:ext></c:extLst>
    </c:chartSpace>`;
    const node = parseChartPart(xml, undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.valueFormat).toBe('0.00%');
    const holder = parseXml(
      `<c:numCache xmlns:c="${C}" xmlns:c16r2="${C16R2}"><c:formatCode>0</c:formatCode><c16r2:formatCode2>$#,##0</c16r2:formatCode2></c:numCache>`,
    );
    expect(parseChart16Extensions(holder).formatCode2).toBe('$#,##0');
  });

  it('dml.chart16Ext.dataDisplayOptions16: switch block; absence means no special options', () => {
    const withOpt = parseChart16Extensions(
      parseXml(
        `<c:chartSpace xmlns:c="${C}" xmlns:c16r3="${C16R3}"><c16r3:dataDisplayOptions16><c16r3:dispNaAsBlank val="0"/></c16r3:dataDisplayOptions16></c:chartSpace>`,
      ),
    );
    expect(withOpt.dataDisplayOptions16).toEqual({ dispNaAsBlank: false });
    const absent = parseChart16Extensions(parseXml(`<c:chartSpace xmlns:c="${C}"/>`));
    expect(absent.dataDisplayOptions16).toBeUndefined();
  });

  it('dml.chart16Ext.dispNaAsBlank: #N/A becomes a blank gap when enabled', () => {
    expect(isChartNaError('#N/A')).toBe(true);
    expect(isChartNaError('1')).toBe(false);
    const enabled = chartSpace(
      `<c:lineChart>${ser(strLit(['a', 'b', 'c']), numLit([1, '#N/A', 3]))}</c:lineChart>`,
      `<c:extLst><c:ext><c16r3:dataDisplayOptions16><c16r3:dispNaAsBlank val="1"/></c16r3:dataDisplayOptions16></c:ext></c:extLst>`,
    );
    const on = parseChartPart(enabled, undefined, { partPath: 'word/charts/chart1.xml' });
    expect(on?.dispBlanksAs).toBe('gap');
    expect(on?.series[0]?.blankIndices).toEqual([1]);
    expect(on?.series[0]?.values[1]).toBe(0);
    const disabled = chartSpace(
      `<c:lineChart>${ser(strLit(['a', 'b', 'c']), numLit([1, '#N/A', 3]))}</c:lineChart>`,
      `<c:extLst><c:ext><c16r3:dataDisplayOptions16><c16r3:dispNaAsBlank/></c16r3:dataDisplayOptions16></c:ext></c:extLst>`,
    );
    const off = parseChartPart(disabled, undefined, { partPath: 'word/charts/chart1.xml' });
    expect(off?.series[0]?.blankIndices).toBeUndefined();
  });

  it('dml.chart16Ext.viewerChecklist: DOCX ZIP wires exceptions, formatCode2, multiLvlStrLit, dispNaAsBlank', () => {
    const exceptions = `<c:extLst><c:ext>
      <c16:categoryFilterExceptions>
        <c16:categoryFilterException>
          <c16:uniqueId val="{PT}"/>
          <c:spPr><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></c:spPr>
          <c:dLbl><c:idx val="1"/></c:dLbl>
        </c16:categoryFilterException>
      </c16:categoryFilterExceptions>
      <c16:datapointuniqueidmap>
        <c16:ptentry><c16:ptidx val="1"/><c16:uniqueID val="{PT}"/></c16:ptentry>
      </c16:datapointuniqueidmap>
    </c:ext></c:extLst>`;
    const xml = `${XML}<c:chartSpace ${CHART_NS}>
      <c:chart>
        <c:plotArea>
          <c:barChart><c:barDir val="col"/>${ser(strLit(['x', 'y']), numLit([4, 5]), exceptions)}</c:barChart>
          <c:valAx><c:axId val="1"/><c:numFmt formatCode="General"/></c:valAx>
        </c:plotArea>
      </c:chart>
      <c:extLst><c:ext>
        <c16r2:formatCode2>0%</c16r2:formatCode2>
        <c16r3:dataDisplayOptions16><c16r3:dispNaAsBlank val="1"/></c16r3:dataDisplayOptions16>
      </c:ext></c:extLst>
    </c:chartSpace>`;
    const bytes = makeDocx({
      body: `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1000000" cy="1000000"/><wp:docPr id="1" name="c"/><a:graphic><a:graphicData uri="${C}"><c:chart r:id="rChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
      extraRels: `<Relationship Id="rChart" Type="${RT}/chart" Target="charts/chart1.xml"/>`,
      extraOverrides: `<Override PartName="/word/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
      extra: { 'word/charts/chart1.xml': strToU8(xml) },
    });
    const doc = parseDocx(bytes);
    const chart = charts(doc)[0];
    expect(chart).toBeDefined();
    expect(chart?.valueFormat).toBe('0%');
    expect(chart?.series[0]?.pointColors?.[1]?.toLowerCase()).toBe('#00ff00');
    expect(chart?.series[0]?.pointLabels?.[1]).toBe('1');
  });
});

describe('Wave 26B synthetic drawing ZIP extras', () => {
  it('sizeRelH/sizeRelV fallback when wp:extent is zero', () => {
    const body = `<w:p><w:r><w:drawing><wp:anchor behindDoc="1">
      <wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH>
      <wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>
      <wp:extent cx="0" cy="0"/>
      <wp14:sizeRelH relativeFrom="page"><wp14:pctWidth>50000</wp14:pctWidth></wp14:sizeRelH>
      <wp14:sizeRelV relativeFrom="page"><wp14:pctHeight>25000</wp14:pctHeight></wp14:sizeRelV>
      <wp:wrapNone/>
      <wp:docPr id="1" name="Rel"/>
      <a:graphic><a:graphicData uri="${WPS}">
        <wps:wsp><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="112233"/></a:solidFill></wps:spPr><wps:bodyPr/>
        </wps:wsp>
      </a:graphicData></a:graphic>
    </wp:anchor></w:drawing></w:r></w:p>`;
    const doc = parseDocx(makeDocx({ body }));
    const img = images(doc)[0];
    expect(img?.anchor?.widthPt).toBeCloseTo(DEFAULT_WP14_PAGE.widthPt * 0.5, 5);
    expect(img?.anchor?.heightPt).toBeCloseTo(DEFAULT_WP14_PAGE.heightPt * 0.25, 5);
  });

  it('canvas picture child is embedded instead of dropping the canvas', () => {
    const body = `<w:p><w:r><w:drawing><wp:inline>
      <wp:extent cx="914400" cy="914400"/><wp:docPr id="2" name="cv"/>
      <a:graphic><a:graphicData uri="${WPC}">
        <wpc:wpc>
          <pic:pic>
            <pic:nvPicPr><pic:cNvPr id="1" name="p"/></pic:nvPicPr>
            <pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill>
            <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></pic:spPr>
          </pic:pic>
        </wpc:wpc>
      </a:graphicData></a:graphic>
    </wp:inline></w:drawing></w:r></w:p>`;
    const doc = parseDocx(
      makeDocx({
        body,
        extraRels: `<Relationship Id="rImg" Type="${RT}/image" Target="media/p.png"/>`,
        extra: { 'word/media/p.png': PNG_1X1 },
      }),
    );
    expect(doc.diagnostics.filter((d) => d.code === 'UNSUPPORTED_DRAWING')).toEqual([]);
    const svg = assetText(doc, images(doc)[0]!.assetId);
    expect(svg).toContain('data:image/png;base64,');
  });
});

describe('wave26b fact coverage', () => {
  const factDir = '../../../tools/validation/vendor/office-format-facts/facts/';
  const ids = (file: string): string[] =>
    (JSON.parse(readFileSync(fileURLToPath(new URL(factDir + file, import.meta.url)), 'utf8')) as { facts: { id: string }[] }).facts.map(
      (f) => f.id,
    );
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  it('covers all 18 wml drawing-shapes-groups-canvas facts', () => {
    const list = ids('wml-drawing-shapes-groups-canvas.json');
    expect(list).toHaveLength(18);
    for (const id of list) expect(source.includes(`it('${id}`) || source.includes(`describe('${id}'`), id).toBe(true);
  });

  it('covers all 16 dml chart 2014-2017 extension facts', () => {
    const list = ids('dml-chart-2014-2017-extensions.json');
    expect(list).toHaveLength(16);
    for (const id of list) expect(source.includes(`it('${id}`) || source.includes(`describe('${id}'`), id).toBe(true);
  });
});
