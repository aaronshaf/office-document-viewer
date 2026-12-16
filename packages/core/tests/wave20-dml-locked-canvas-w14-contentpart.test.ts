import { describe, expect, it } from 'vitest';
import { parseXml } from '../src/xml/parser.js';
import { NS } from '../src/xml/namespaces.js';
import {
  DML_LOCKED_CANVAS_NAMESPACES,
  extractW14ContentPartsFromHost,
  isGraphicDataLockedCanvas,
  isGraphicDataW14ContentPart,
  isLockedCanvasNamespace,
  parseLockedCanvas,
  parseW14ContentPart,
} from '../src/formats/ooxml/lockedCanvasAndContentParts.js';

describe('Wave 20 — dml-locked-canvases-and-contentparts (ECMA-376 §20.3 & MS-ODRAWXML §2.15)', () => {
  it('registers lockedCanvas and w14 namespaces and enforces namespace gate vs editable a:grpSp', () => {
    expect(DML_LOCKED_CANVAS_NAMESPACES.dlckcnv).toBe('http://purl.oclc.org/ooxml/drawingml/lockedCanvas');
    expect(DML_LOCKED_CANVAS_NAMESPACES.w14).toBe('http://schemas.microsoft.com/office/word/2010/wordml');
    expect(isLockedCanvasNamespace(NS.dlckcnv)).toBe(true);
    expect(isLockedCanvasNamespace(NS.dlckcnvTransitional)).toBe(true);
    expect(isLockedCanvasNamespace(NS.a)).toBe(false);

    // Ordinary editable a:grpSp must NOT be parsed as a lockedCanvas even with matching CT_GvmlGroupShape children
    const editableGroup = parseXml(
      `<a:grpSp xmlns:a="${NS.a}">
        <a:nvGrpSpPr><a:cNvPr id="1" name="Group"/><a:cNvGrpSpPr/></a:nvGrpSpPr>
        <a:grpSpPr/>
        <a:sp/>
      </a:grpSp>`,
      'slide1.xml',
    );
    expect(parseLockedCanvas(editableGroup)).toBeUndefined();
  });

  it('parses dlckcnv:lockedCanvas inside a:graphicData with all 6 gvml child kinds and readOnly contract', () => {
    const gd = parseXml(
      `<a:graphicData xmlns:a="${NS.a}" xmlns:dlckcnv="${NS.dlckcnv}" uri="${NS.dlckcnv}">
        <dlckcnv:lockedCanvas>
          <a:nvGrpSpPr><a:cNvPr id="10" name="DiagramCanvas" descr="Read-only vector art"/><a:cNvGrpSpPr/></a:nvGrpSpPr>
          <a:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm></a:grpSpPr>
          <a:txSp/>
          <a:sp/>
          <a:cxnSp/>
          <a:pic/>
          <a:graphicFrame/>
          <a:grpSp>
            <a:nvGrpSpPr><a:cNvPr id="11" name="Nested"/><a:cNvGrpSpPr/></a:nvGrpSpPr>
            <a:grpSpPr/>
            <a:sp/>
          </a:grpSp>
          <a:extLst/>
        </dlckcnv:lockedCanvas>
      </a:graphicData>`,
      'document.xml',
    );
    expect(isGraphicDataLockedCanvas(gd)).toBe(true);
    const tree = parseLockedCanvas(gd);
    expect(tree).toBeDefined();
    expect(tree?.locked).toBe(true);
    expect(tree?.root.readOnly).toBe(true);
    expect(tree?.root.nvGrpSpPr).toEqual({
      id: '10',
      name: 'DiagramCanvas',
      descr: 'Read-only vector art',
      hasCNvGrpSpPr: true,
    });
    expect(tree?.root.grpSpPr).toBeDefined();
    expect(tree?.root.extLst).toBeDefined();
    expect(tree?.root.children.map((c) => c.kind)).toEqual(['txSp', 'sp', 'cxnSp', 'pic', 'graphicFrame', 'grpSp']);
    const nested = tree!.root.children[5]!;
    expect(nested.kind).toBe('grpSp');
    if (nested.kind === 'grpSp') {
      expect(nested.readOnly).toBe(true);
      expect(nested.children).toHaveLength(1);
    }
  });

  it('parses w14:contentPart with nvContentPartPr, xfrm, bwMode, and hosts (graphicData, wpg:wgp, wpc:wpc)', () => {
    const cpXml = `<w14:contentPart xmlns:w14="${NS.w14}" xmlns:a="${NS.a}" xmlns:r="${NS.r}" r:id="rId12" bwMode="gray">
      <w14:nvContentPartPr>
        <w14:cNvPr id="4" name="InkOverlay" descr="Handwritten signature"/>
        <w14:cNvContentPartPr/>
      </w14:nvContentPartPr>
      <w14:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="228600"/></w14:xfrm>
      <w14:extLst/>
    </w14:contentPart>`;
    const cp = parseW14ContentPart(parseXml(cpXml, 'document.xml'));
    expect(cp).toEqual({
      rId: 'rId12',
      bwMode: 'gray',
      nvContentPartPr: {
        id: '4',
        name: 'InkOverlay',
        descr: 'Handwritten signature',
        hasInkProps: true,
      },
      xfrm: expect.any(Object),
      extLst: expect.any(Object),
    });

    const gdHost = parseXml(
      `<a:graphicData xmlns:a="${NS.a}" xmlns:w14="${NS.w14}" xmlns:r="${NS.r}" uri="${NS.w14}">
        <w14:contentPart r:id="rId5"/>
      </a:graphicData>`,
      'document.xml',
    );
    expect(isGraphicDataW14ContentPart(gdHost)).toBe(true);
    expect(extractW14ContentPartsFromHost(gdHost)).toEqual({
      hostKind: 'graphicData',
      hasCanvasBackground: false,
      contentParts: [{ rId: 'rId5', bwMode: 'auto' }],
    });

    const wpgHost = parseXml(
      `<wpg:wgp xmlns:wpg="${NS.wpg}" xmlns:w14="${NS.w14}" xmlns:r="${NS.r}">
        <wpg:cNvGrpSpPr/><wpg:grpSpPr/><w14:contentPart r:id="rId6" bwMode="black"/>
      </wpg:wgp>`,
      'document.xml',
    );
    expect(extractW14ContentPartsFromHost(wpgHost)).toEqual({
      hostKind: 'wpg',
      hasCanvasBackground: false,
      contentParts: [{ rId: 'rId6', bwMode: 'black' }],
    });

    const wpcHost = parseXml(
      `<wpc:wpc xmlns:wpc="${NS.wpc}" xmlns:w14="${NS.w14}" xmlns:r="${NS.r}">
        <wpc:bg/><wpc:whole/><w14:contentPart r:id="rId7"/>
      </wpc:wpc>`,
      'document.xml',
    );
    expect(extractW14ContentPartsFromHost(wpcHost)).toEqual({
      hostKind: 'wpc',
      hasCanvasBackground: true,
      contentParts: [{ rId: 'rId7', bwMode: 'auto' }],
    });
  });
});
