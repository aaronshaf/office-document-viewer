import { describe, expect, it } from 'vitest';
import { parseXml } from '../src/xml/parser.js';
import { NS } from '../src/xml/namespaces.js';
import { parseSmartArtDiagram } from '../src/formats/ooxml/smartArt.js';
import {
  DML_DGM_EXT_NAMESPACES,
  formatDgm1611AutoBullet,
  isDgmExtNamespace,
  parseDgm14Boolean,
  parseDgm14PointNv,
  parseDgm14RecolorImg,
  parseDgm1611AutoBulletList,
  parseDgm1612LstStyle,
  parseDgm1612ShapePropertiesExt,
  parseDspDataModelExt,
  parseDspDrawing,
  resolveDgm1612ParagraphProps,
} from '../src/formats/ooxml/smartArtExtensions.js';
import {
  DML_CORE_EXT_NAMESPACES,
  isDmlCoreExtNamespace,
  parseA15Extensions,
  parseA1611PicAttrSrcUrl,
  parseA16StableDrawingIds,
  parseAclshClassification,
  parseAdecDecorative,
  parseAhypHyperlinkColor,
  parseC14InvertSolidFillFmt,
  parseC14PivotOptions,
  parseC14PivotSourceExt,
  parseCdr14ContentPart,
  parseModernCanvasEmbeds,
  parsePic14PictureExtensions,
  parseThm15ThemeFamily,
  parseXdr14ContentPart,
  resolveC14ExtendedChartStyle,
} from '../src/formats/ooxml/drawingExtensions.js';

describe('Wave 19 — dml-smartart-diagram-extensions (MS-ODRAWXML §2.9, §2.10, §2.28, §2.32)', () => {
  it('registers all four diagram extension namespaces', () => {
    expect(DML_DGM_EXT_NAMESPACES.dsp).toBe('http://schemas.microsoft.com/office/drawing/2008/diagram');
    expect(DML_DGM_EXT_NAMESPACES.dgm14).toBe('http://schemas.microsoft.com/office/drawing/2010/diagram');
    expect(DML_DGM_EXT_NAMESPACES.dgm1611).toBe('http://schemas.microsoft.com/office/drawing/2016/11/diagram');
    expect(DML_DGM_EXT_NAMESPACES.dgm1612).toBe('http://schemas.microsoft.com/office/drawing/2016/12/diagram');
    expect(isDgmExtNamespace(NS.dsp)).toBe(true);
    expect(isDgmExtNamespace('http://example.invalid')).toBe(false);
  });

  it('parses dgm14:cNvPr metadata and dgm14:recolorImg with absent val defaulting to false', () => {
    const xml = `<dgm:pt xmlns:dgm="${NS.dgm}" xmlns:dgm14="${NS.dgm14}">
      <dgm14:cNvPr id="7" name="Node A" descr="Architecture block"/>
      <dgm14:recolorImg/>
    </dgm:pt>`;
    const root = parseXml(xml, 'data.xml');
    expect(parseDgm14PointNv(root)).toEqual({ id: '7', name: 'Node A', descr: 'Architecture block' });
    expect(parseDgm14RecolorImg(root)).toBe(false);
    expect(parseDgm14Boolean(undefined)).toBe(false);

    const enabled = parseXml(`<root xmlns:dgm14="${NS.dgm14}"><dgm14:recolorImg val="1"/></root>`, 'data.xml');
    expect(parseDgm14RecolorImg(enabled)).toBe(true);
  });

  it('parses dsp:dataModelExt, dsp:drawing/spTree/sp/grpSp with modelId binding, and renders via live SmartArt parser', () => {
    const dataXml = `<dgm:dataModel xmlns:dgm="${NS.dgm}" xmlns:a="${NS.a}" xmlns:dsp="${NS.dsp}">
      <dgm:ptLst>
        <dgm:pt modelId="{1111}" type="node"><dgm:t><a:p><a:r><a:t>Alpha</a:t></a:r></a:p></dgm:t></dgm:pt>
      </dgm:ptLst>
      <dgm:extLst>
        <a:ext uri="${NS.dsp}">
          <dsp:dataModelExt relId="rId9" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/>
        </a:ext>
      </dgm:extLst>
    </dgm:dataModel>`;
    const dmExt = parseDspDataModelExt(parseXml(dataXml, 'data.xml'));
    expect(dmExt).toEqual({
      relId: 'rId9',
      minVer: 'http://schemas.openxmlformats.org/drawingml/2006/diagram',
      extensionUri: NS.dsp,
    });

    const drawingXml = `<dsp:drawing xmlns:dsp="${NS.dsp}" xmlns:a="${NS.a}">
      <dsp:spTree>
        <dsp:nvGrpSpPr/><dsp:grpSpPr/>
        <dsp:sp modelId="{1111}">
          <dsp:nvSpPr/>
          <dsp:spPr><a:xfrm><a:off x="91440" y="91440"/><a:ext cx="914400" cy="457200"/></a:xfrm></dsp:spPr>
          <dsp:txXfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></dsp:txXfrm>
        </dsp:sp>
        <dsp:grpSp>
          <dsp:nvGrpSpPr/><dsp:grpSpPr/>
          <dsp:sp modelId="{2222}"><dsp:nvSpPr/><dsp:spPr/></dsp:sp>
        </dsp:grpSp>
      </dsp:spTree>
    </dsp:drawing>`;
    const tree = parseDspDrawing(parseXml(drawingXml, 'drawing.xml'));
    expect(tree?.shapesByModelId.has('{1111}')).toBe(true);
    expect(tree?.shapesByModelId.get('{1111}')?.txXfrm).toBeDefined();
    expect(tree?.shapesByModelId.has('{2222}')).toBe(true);

    const rendered = parseSmartArtDiagram({ drawingXml, dataXml, widthPt: 300, heightPt: 200 });
    expect(rendered?.source).toBe('dsp');
    expect(rendered?.altList).toContain('Alpha');
  });

  it('parses dgm1611 autoBuNodeInfoLst and formats leadZeros & prefix on buAutoNum only', () => {
    const xml = `<root xmlns:dgm1611="${NS.dgm1611}" xmlns:a="${NS.a}">
      <dgm1611:autoBuNodeInfoLst>
        <dgm1611:autoBuNodeInfo lvl="0" ptType="sibTrans">
          <dgm1611:buPr prefix="S-" leadZeros="1"><a:buAutoNum type="arabicPeriod" startAt="1"/></dgm1611:buPr>
        </dgm1611:autoBuNodeInfo>
        <dgm1611:autoBuNodeInfo lvl="1" ptType="parTrans">
          <dgm1611:buPr prefix="ignored" leadZeros="1"><a:buChar char="–"/></dgm1611:buPr>
        </dgm1611:autoBuNodeInfo>
      </dgm1611:autoBuNodeInfoLst>
    </root>`;
    const list = parseDgm1611AutoBulletList(parseXml(xml, 'data.xml'));
    expect(list).toHaveLength(2);
    expect(formatDgm1611AutoBullet(list[0]!.buPr, 3)).toBe('S-03');
    expect(formatDgm1611AutoBullet(list[0]!.buPr, 12)).toBe('S-12');
    expect(formatDgm1611AutoBullet(list[1]!.buPr, 1)).toBe('–');
  });

  it('parses dgm1612:lstStyle with level-over-default precedence and dgm1612:spPr overlay', () => {
    const xml = `<root xmlns:dgm1612="${NS.dgm1612}" xmlns:a="${NS.a}">
      <dgm1612:lstStyle>
        <a:defPPr algn="l"/>
        <a:lvl1pPr algn="ctr"/>
        <a:lvl9pPr algn="r"/>
      </dgm1612:lstStyle>
      <dgm1612:spPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill></dgm1612:spPr>
    </root>`;
    const root = parseXml(xml, 'data.xml');
    const lstStyle = parseDgm1612LstStyle(root);
    expect(lstStyle?.levels.has(0)).toBe(true);
    expect(lstStyle?.levels.has(8)).toBe(true);
    const localPPr = parseXml(`<a:pPr xmlns:a="${NS.a}" algn="just"/>`, 'p.xml');
    const chain = resolveDgm1612ParagraphProps(lstStyle, 0, localPPr);
    expect(chain.map((e) => e.localName)).toEqual(['defPPr', 'lvl1pPr', 'pPr']);
    expect(parseDgm1612ShapePropertiesExt(root)).toBeDefined();
  });
});

describe('Wave 19 — dml-2010-2022-drawing-theme-extensions (MS-ODRAWXML §2.4–§2.43)', () => {
  it('registers all fifteen extension namespaces', () => {
    expect(Object.keys(DML_CORE_EXT_NAMESPACES)).toHaveLength(15);
    for (const uri of Object.values(DML_CORE_EXT_NAMESPACES)) {
      expect(isDmlCoreExtNamespace(uri)).toBe(true);
    }
  });

  it('parses thm15:themeFamily, cdr14:contentPart, and xdr14:contentPart', () => {
    const thm = parseXml(
      `<a:theme xmlns:a="${NS.a}" xmlns:thm15="${NS.thm15}">
        <thm15:themeFamily name="Office Theme" id="{62F939B6-93AF-4DB8-9C6B-D6C7DFDC589F}" vid="{4A3C46E8-61CC-4603-A589-7422A47A8E4A}"/>
      </a:theme>`,
      'theme1.xml',
    );
    expect(parseThm15ThemeFamily(thm)).toEqual({
      name: 'Office Theme',
      id: '{62F939B6-93AF-4DB8-9C6B-D6C7DFDC589F}',
      vid: '{4A3C46E8-61CC-4603-A589-7422A47A8E4A}',
    });

    const cdr = parseXml(
      `<root xmlns:cdr14="${NS.cdr14}" xmlns:r="${NS.r}">
        <cdr14:contentPart r:id="rId4" bwMode="gray"><cdr14:nvPr macro="Mod1.Run" fPublished="1"/></cdr14:contentPart>
      </root>`,
      'chart.xml',
    );
    expect(parseCdr14ContentPart(cdr)).toEqual({
      namespace: 'cdr14',
      rId: 'rId4',
      bwMode: 'gray',
      macro: 'Mod1.Run',
      fPublished: true,
    });

    const xdr = parseXml(
      `<root xmlns:xdr14="${NS.xdr14}" xmlns:r="${NS.r}"><xdr14:contentPart r:id="rId2"/></root>`,
      'drawing1.xml',
    );
    expect(parseXdr14ContentPart(xdr)).toEqual({ namespace: 'xdr14', rId: 'rId2', bwMode: 'auto' });
  });

  it('enforces c14 pivotOptions pivotSource guard, invertSolidFillFmt eligibility, and +100 style mapping', () => {
    const chartSpace = parseXml(
      `<c:chartSpace xmlns:c="${NS.c}" xmlns:c14="${NS.c14}" xmlns:a="${NS.a}">
        <c14:style val="118"/>
        <c:style val="18"/>
        <c:pivotSource/>
        <c:extLst>
          <c:ext>
            <c14:pivotSource><c:name>SalesModel</c:name><c:fmtId val="3"/></c14:pivotSource>
            <c14:pivotOptions>
              <c14:dropZonesVisible val="1"/>
              <c14:dropZoneFilter val="1"/>
              <c14:dropZoneCategories/>
            </c14:pivotOptions>
          </c:ext>
        </c:extLst>
      </c:chartSpace>`,
      'chart1.xml',
    );
    expect(resolveC14ExtendedChartStyle(chartSpace)).toEqual({ source: 'c14', extendedStyle: 118, coreStyle: 18 });
    expect(parseC14PivotSourceExt(chartSpace)).toEqual({ name: 'SalesModel', fmtId: 3 });
    expect(parseC14PivotOptions(chartSpace)).toEqual({
      dropZonesVisible: true,
      dropZoneFilter: true,
      dropZoneCategories: false,
      dropZoneData: false,
      dropZoneSeries: false,
    });

    const noPivotSource = parseXml(
      `<c:chartSpace xmlns:c="${NS.c}" xmlns:c14="${NS.c14}">
        <c14:pivotOptions><c14:dropZonesVisible val="1"/><c14:dropZoneFilter val="1"/></c14:pivotOptions>
      </c:chartSpace>`,
      'chart2.xml',
    );
    expect(parseC14PivotOptions(noPivotSource)).toBeUndefined();

    const eligibleBar = parseXml(
      `<c:ser xmlns:c="${NS.c}" xmlns:c14="${NS.c14}" xmlns:a="${NS.a}">
        <c:spPr><a:solidFill><a:srgbClr val="0066CC"/></a:solidFill></c:spPr>
        <c:extLst><c:ext><c14:invertSolidFillFmt><c14:spPr><a:solidFill><a:srgbClr val="CC0000"/></a:solidFill></c14:spPr></c14:invertSolidFillFmt></c:ext></c:extLst>
      </c:ser>`,
      'chart1.xml',
    );
    expect(parseC14InvertSolidFillFmt(eligibleBar, 'bar')).toBeDefined();
    expect(parseC14InvertSolidFillFmt(eligibleBar, 'line')).toBeUndefined();
  });

  it('parses a15, pic14, a16, a1611, adec, ahyp, aclsh, and modern canvas embeds (aoe/asl/alf/aif)', () => {
    const xml = `<root
      xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:a15="${NS.a15}" xmlns:pic14="${NS.pic14}"
      xmlns:a16="${NS.a16}" xmlns:a1611="${NS.a1611}" xmlns:adec="${NS.adec}"
      xmlns:ahyp="${NS.ahyp}" xmlns:aclsh="${NS.aclsh}"
      xmlns:aoe="${NS.aoe}" xmlns:asl="${NS.asl}" xmlns:alf="${NS.alf}" xmlns:aif="${NS.aif}">
      <a15:backgroundPr bwMode="auto" bwPure="white" bwNormal="gray" targetScreenSize="1024x768"/>
      <a15:nonVisualGroupProps/>
      <a15:objectPr/>
      <a15:signatureLine isSignatureLine="1" id="{AAAA}" provId="{BBBB}" allowComments="1" showSignDate="0" suggestedSigner="Dr. Ada Lovelace"/>
      <pic14:style/><pic14:extLst/>
      <a16:creationId id="{CCCC}"/>
      <a16:colId val="4"/><a16:rowId val="9"/>
      <a16:predDERef pred="{DDDD}"/>
      <a16:cxnDERefs st="{EEEE}" end="{FFFF}"/>
      <a1611:picAttrSrcUrl r:id="rId22"/>
      <adec:decorative val="1"/>
      <ahyp:hlinkClr val="tx"/>
      <aclsh:classification classificationOutcomeType="watermark"/>
      <aoe:oembed oEmbedUrl="https://example.org/embed/1" mediaType="video/mp4" picLocksAutoForOEmbed="1"/>
      <asl:scriptLink val="https://scripts.example.org/run"/>
      <alf:liveFeedProps><alf:backgroundProps><alf:Blur/></alf:backgroundProps></alf:liveFeedProps>
      <aif:imageFormula formula='=IMAGE("https://example.org/a.png")'/>
    </root>`;
    const root = parseXml(xml, 'slide1.xml');

    const a15 = parseA15Extensions(root);
    expect(a15.backgroundPr).toEqual({ bwMode: 'auto', bwPure: 'white', bwNormal: 'gray', targetScreenSize: '1024x768' });
    expect(a15.hasNonVisualGroupProps).toBe(true);
    expect(a15.hasObjectPr).toBe(true);
    expect(a15.signatureLine).toEqual({
      isSignatureLine: true,
      id: '{AAAA}',
      provId: '{BBBB}',
      allowComments: true,
      showSignDate: false,
      suggestedSigner: 'Dr. Ada Lovelace',
    });

    const pic14 = parsePic14PictureExtensions(root);
    expect(pic14.style).toBeDefined();
    expect(pic14.extLst).toBeDefined();

    expect(parseA16StableDrawingIds(root)).toEqual({
      creationId: '{CCCC}',
      colId: 4,
      rowId: 9,
      predDERef: '{DDDD}',
      cxnStartId: '{EEEE}',
      cxnEndId: '{FFFF}',
    });
    expect(parseA1611PicAttrSrcUrl(root)).toBe('rId22');
    expect(parseAdecDecorative(root)).toBe(true);
    expect(parseAhypHyperlinkColor(root)).toBe('tx');
    expect(parseAclshClassification(root)).toBe('watermark');
    expect(parseModernCanvasEmbeds(root)).toEqual({
      oembed: {
        oEmbedUrl: 'https://example.org/embed/1',
        mediaType: 'video/mp4',
        picLocksAutoForOEmbed: true,
      },
      scriptLinkUrl: 'https://scripts.example.org/run',
      liveFeedBackground: 'Blur',
      imageFormula: '=IMAGE("https://example.org/a.png")',
    });
  });
});
