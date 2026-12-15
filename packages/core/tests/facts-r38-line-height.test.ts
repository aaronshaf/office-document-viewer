import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DiagnosticCollector } from '../src/diagnostics.js';
import { parseDocx } from '../src/formats/docx/index.js';
import { parseOdt } from '../src/formats/odf/index.js';
import { parseBodyPr, parseTextBody, type TextParseContext } from '../src/formats/pptx/text.js';
import {
  mapTextVerticalAlignToCss,
  naturalFontLineFactor,
  resolveDmlEffectiveLinePct,
  resolveOdfEffectiveLineHeightPt,
  snapLineHeightToGridPt,
  type BlockNode,
  type FlowDocumentIR,
  type ParagraphStyle,
} from '../src/index.js';
import { parseXml } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

describe('line-height pure helpers', () => {
  it('naturalFontLineFactor', () => {
    expect(naturalFontLineFactor('Calibri')).toBe(1.22);
    expect(naturalFontLineFactor('"Times New Roman", serif')).toBe(1.15);
    expect(naturalFontLineFactor("'Georgia'")).toBe(1.14);
    expect(naturalFontLineFactor('Cousine')).toBe(1.13);
    expect(naturalFontLineFactor('Aptos')).toBe(1.2);
    expect(naturalFontLineFactor('Yu Gothic')).toBe(1.25);
    expect(naturalFontLineFactor('Unknown Font')).toBe(1.15);
    expect(naturalFontLineFactor(undefined)).toBe(1.15);
    expect(naturalFontLineFactor('Calibri', true)).toBe(1);
  });

  it('snapLineHeightToGridPt', () => {
    expect(snapLineHeightToGridPt(12.5, 18)).toBe(18);
    expect(snapLineHeightToGridPt(18, 18)).toBe(18);
    expect(snapLineHeightToGridPt(18.000000000000004, 18)).toBe(18);
    expect(snapLineHeightToGridPt(18.5, 18)).toBe(36);
    expect(snapLineHeightToGridPt(12.5, 18, false)).toBe(12.5);
    expect(snapLineHeightToGridPt(12.5, undefined)).toBe(12.5);
    expect(snapLineHeightToGridPt(12.5, 0)).toBe(12.5);
    expect(snapLineHeightToGridPt(0, 18)).toBe(0);
  });

  it('resolveOdfEffectiveLineHeightPt follows ODF precedence', () => {
    const base = { contentLineHeightPt: 12, atLeastPt: 20, extraSpacingPt: 4 };
    expect(resolveOdfEffectiveLineHeightPt({ ...base, foLineHeight: 'normal' })).toBe(12);
    expect(resolveOdfEffectiveLineHeightPt({ ...base, foLineHeight: 150, foLineHeightIsPercent: true })).toBe(18);
    expect(resolveOdfEffectiveLineHeightPt({ ...base, foLineHeight: 30 })).toBe(30);
    expect(resolveOdfEffectiveLineHeightPt(base)).toBe(20);
    expect(resolveOdfEffectiveLineHeightPt({ contentLineHeightPt: 12, extraSpacingPt: 4 })).toBe(16);
    expect(resolveOdfEffectiveLineHeightPt({ contentLineHeightPt: 12 })).toBe(12);
    // conformance vectors
    expect(resolveOdfEffectiveLineHeightPt({ foLineHeight: 'normal', atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 })).toBe(12);
    expect(resolveOdfEffectiveLineHeightPt({ atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 })).toBe(20);
  });

  it('resolveDmlEffectiveLinePct subtracts and clamps', () => {
    expect(resolveDmlEffectiveLinePct(120000, 20000)).toBe(100000);
    expect(resolveDmlEffectiveLinePct(120000)).toBe(120000);
    expect(resolveDmlEffectiveLinePct(10000, 20000)).toBe(0);
    expect(resolveDmlEffectiveLinePct(120000, -5)).toBe(120000);
  });

  it('mapTextVerticalAlignToCss', () => {
    expect(mapTextVerticalAlignToCss('top')).toBe('top');
    expect(mapTextVerticalAlignToCss('center')).toBe('middle');
    expect(mapTextVerticalAlignToCss('middle')).toBe('middle');
    expect(mapTextVerticalAlignToCss('baseline')).toBe('baseline');
    expect(mapTextVerticalAlignToCss('bottom')).toBe('bottom');
    expect(mapTextVerticalAlignToCss('auto')).toBeUndefined();
    expect(mapTextVerticalAlignToCss(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

function makeDocx(body: string, opts: { settings?: string; styles?: string; sectPr?: string } = {}): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}<w:sectPr>${opts.sectPr ?? ''}</w:sectPr></w:body></w:document>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/><Relationship Id="rId3" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    ),
    'word/styles.xml': strToU8(`<?xml version="1.0"?><w:styles xmlns:w="${W}">${opts.styles ?? ''}</w:styles>`),
    'word/settings.xml': strToU8(`<?xml version="1.0"?><w:settings xmlns:w="${W}">${opts.settings ?? ''}</w:settings>`),
  });
}

function firstParaStyle(doc: FlowDocumentIR, index = 0): ParagraphStyle {
  const paras = (doc.sections[0]?.blocks ?? []).filter((b: BlockNode) => b.kind === 'paragraph');
  const p = paras[index];
  if (p === undefined || p.kind !== 'paragraph') throw new Error('no paragraph');
  return p.style;
}

describe('DOCX w:docGrid', () => {
  const pageSetupOf = (sectPr: string) => parseDocx(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', { sectPr })).sections[0]!.pageSetup;

  it('enables the pitch for type=lines, linesAndChars and snapToChars', () => {
    const lines = pageSetupOf('<w:docGrid w:type="lines" w:linePitch="360"/>');
    expect(lines.lineGridMode).toBe('lines');
    expect(lines.lineGridPitchPt).toBe(18);
    const both = pageSetupOf('<w:docGrid w:type="linesAndChars" w:linePitch="312"/>');
    expect(both.lineGridMode).toBe('linesAndChars');
    expect(both.lineGridPitchPt).toBeCloseTo(15.6, 5);
    const snap = pageSetupOf('<w:docGrid w:type="snapToChars" w:linePitch="360"/>');
    expect(snap.lineGridMode).toBe('snapToChars');
    expect(snap.lineGridPitchPt).toBe(18);
  });

  it('does not enable snapping for default / missing pitch', () => {
    for (const grid of ['<w:docGrid w:linePitch="360"/>', '<w:docGrid w:type="default" w:linePitch="360"/>', '<w:docGrid w:type="lines"/>', '<w:docGrid w:type="lines" w:linePitch="0"/>']) {
      const ps = pageSetupOf(grid);
      expect(ps.lineGridPitchPt).toBeUndefined();
      expect(ps.lineGridMode).toBeUndefined();
    }
    expect(pageSetupOf('').lineGridPitchPt).toBeUndefined();
  });
});

describe('DOCX w:snapToGrid', () => {
  it('reports only explicit false and honours cascade overrides', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="NoSnap"><w:name w:val="NoSnap"/><w:pPr><w:snapToGrid w:val="0"/></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Child"><w:name w:val="Child"/><w:basedOn w:val="NoSnap"/><w:pPr><w:snapToGrid/></w:pPr></w:style>`;
    const body = `<w:p><w:pPr><w:pStyle w:val="NoSnap"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr><w:r><w:t>b</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="NoSnap"/><w:snapToGrid w:val="true"/></w:pPr><w:r><w:t>c</w:t></w:r></w:p>
      <w:p><w:pPr><w:snapToGrid w:val="off"/></w:pPr><w:r><w:t>d</w:t></w:r></w:p>
      <w:p><w:r><w:t>e</w:t></w:r></w:p>`;
    const doc = parseDocx(makeDocx(body, { styles }));
    expect(firstParaStyle(doc, 0).snapToGrid).toBe(false);
    expect('snapToGrid' in firstParaStyle(doc, 1)).toBe(false);
    expect('snapToGrid' in firstParaStyle(doc, 2)).toBe(false);
    expect(firstParaStyle(doc, 3).snapToGrid).toBe(false);
    expect('snapToGrid' in firstParaStyle(doc, 4)).toBe(false);
  });

  it('keeps w:textAlignment parsing intact', () => {
    const doc = parseDocx(makeDocx('<w:p><w:pPr><w:textAlignment w:val="center"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>'));
    expect(firstParaStyle(doc).textVerticalAlign).toBe('center');
  });
});

describe('DOCX w:compat flags', () => {
  const compatOf = (inner: string) => parseDocx(makeDocx('<w:p/>', { settings: `<w:compat>${inner}</w:compat>` })).compat;

  it('reads noLeading / suppressTopSpacing / suppressTopSpacingWP', () => {
    expect(compatOf('<w:noLeading/>')).toEqual({ noLeading: true });
    expect(compatOf('<w:suppressTopSpacing/><w:suppressTopSpacingWP w:val="1"/>')).toEqual({ suppressTopSpacing: true, suppressTopSpacingWP: true });
  });

  it('omits compat when no flag is on', () => {
    expect(compatOf('<w:noLeading w:val="0"/>')).toBeUndefined();
    expect(compatOf('<w:compatSetting w:name="compatibilityMode" w:uri="x" w:val="15"/>')).toBeUndefined();
    expect(parseDocx(makeDocx('<w:p/>')).compat).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ODF
// ---------------------------------------------------------------------------

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
].join(' ');

function makeOdt(paraStyles: string, pageLayout = ''): Uint8Array {
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS}><office:automatic-styles>${paraStyles}</office:automatic-styles><office:body><office:text>
    ${[...paraStyles.matchAll(/style:name="(\w+)"/g)].map((m) => `<text:p text:style-name="${m[1]}">t</text:p>`).join('')}
  </office:text></office:body></office:document-content>`;
  const styles = `<?xml version="1.0"?><office:document-styles ${ODF_NS}><office:automatic-styles>${pageLayout}</office:automatic-styles><office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1"/></office:master-styles></office:document-styles>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(content),
    'styles.xml': strToU8(styles),
  });
}

function pstyle(name: string, attrs: string, parent?: string): string {
  return `<style:style style:name="${name}" style:family="paragraph"${parent !== undefined ? ` style:parent-style-name="${parent}"` : ''}><style:paragraph-properties ${attrs}/></style:style>`;
}

function odtParas(xml: Uint8Array): ParagraphStyle[] {
  const doc = parseOdt(xml);
  return (doc.sections[0]?.blocks ?? []).flatMap((b: BlockNode) => (b.kind === 'paragraph' ? [b.style] : []));
}

describe('ODF line height precedence', () => {
  it('normal disables at-least and line-spacing', () => {
    const [p] = odtParas(makeOdt(pstyle('A', 'fo:line-height="normal" style:line-height-at-least="1cm" style:line-spacing="0.2cm"')));
    expect(p!.lineHeightRule).toBe('auto');
    expect(p!.lineHeight).toBeUndefined();
    expect(p!.lineHeightPt).toBeUndefined();
    expect(p!.lineSpacingExtraPt).toBeUndefined();
  });

  it('explicit percent / length beats at-least and line-spacing', () => {
    const [pct, len] = odtParas(
      makeOdt(
        pstyle('A', 'fo:line-height="150%" style:line-height-at-least="1cm" style:line-spacing="0.2cm"') +
          pstyle('B', 'fo:line-height="20pt" style:line-height-at-least="1cm" style:line-spacing="0.2cm"'),
      ),
    );
    expect(pct!.lineHeightRule).toBe('auto');
    expect(pct!.lineHeight).toBeCloseTo(1.5, 5);
    expect(pct!.lineSpacingExtraPt).toBeUndefined();
    expect(len!.lineHeightRule).toBe('exact');
    expect(len!.lineHeightPt).toBe(20);
    expect(len!.lineSpacingExtraPt).toBeUndefined();
  });

  it('at-least and line-spacing coexist when fo:line-height is omitted', () => {
    const [p] = odtParas(makeOdt(pstyle('A', 'style:line-height-at-least="20pt" style:line-spacing="4pt"')));
    expect(p!.lineHeightRule).toBe('atLeast');
    expect(p!.lineHeightPt).toBe(20);
    expect(p!.lineSpacingExtraPt).toBe(4);
  });

  it('inheritance: a child with explicit line-height clears inherited extra spacing, zero clears it too', () => {
    const [parent, fo, zero, inheritsOnly] = odtParas(
      makeOdt(
        pstyle('P', 'style:line-spacing="4pt"') +
          pstyle('C1', 'fo:line-height="120%"', 'P') +
          pstyle('C2', 'style:line-spacing="0pt"', 'P') +
          pstyle('C3', 'fo:text-align="start"', 'P'),
      ),
    );
    expect(parent!.lineSpacingExtraPt).toBe(4);
    expect(fo!.lineSpacingExtraPt).toBeUndefined();
    expect(zero!.lineSpacingExtraPt).toBeUndefined();
    expect(inheritsOnly!.lineSpacingExtraPt).toBe(4);
  });
});

describe('ODF vertical-align / snap-to-layout-grid', () => {
  it('maps style:vertical-align', () => {
    const out = odtParas(
      makeOdt(
        ['top', 'middle', 'baseline', 'bottom', 'auto'].map((v, i) => pstyle(`V${i}`, `style:vertical-align="${v}"`)).join(''),
      ),
    );
    expect(out.map((p) => p.textVerticalAlign)).toEqual(['top', 'center', 'baseline', 'bottom', 'auto']);
  });

  it('reports snap-to-layout-grid only when false', () => {
    const [off, on, inherited] = odtParas(
      makeOdt(
        pstyle('S0', 'style:snap-to-layout-grid="false"') + pstyle('S1', 'style:snap-to-layout-grid="true"') + pstyle('S2', 'style:snap-to-layout-grid="true"', 'S0'),
      ),
    );
    expect(off!.snapToGrid).toBe(false);
    expect('snapToGrid' in on!).toBe(false);
    expect('snapToGrid' in inherited!).toBe(false);
  });
});

describe('ODF page layout grid', () => {
  const layout = (attrs: string) =>
    `<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" ${attrs}/></style:page-layout>`;
  const setup = (attrs: string) => parseOdt(makeOdt(pstyle('A', 'fo:text-align="start"'), layout(attrs))).sections[0]!.pageSetup;

  it('line / both modes combine base and ruby heights', () => {
    const line = setup('style:layout-grid-mode="line" style:layout-grid-base-height="14pt" style:layout-grid-ruby-height="4pt"');
    expect(line.lineGridMode).toBe('lines');
    expect(line.lineGridPitchPt).toBe(18);
    const both = setup('style:layout-grid-mode="both" style:layout-grid-base-height="18pt"');
    expect(both.lineGridMode).toBe('linesAndChars');
    expect(both.lineGridPitchPt).toBe(18);
  });

  it('none / absent mode or missing base height leaves the grid off', () => {
    expect(setup('style:layout-grid-mode="none" style:layout-grid-base-height="14pt"').lineGridPitchPt).toBeUndefined();
    expect(setup('style:layout-grid-base-height="14pt"').lineGridPitchPt).toBeUndefined();
    expect(setup('style:layout-grid-mode="line"').lineGridPitchPt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// PPTX / DrawingML
// ---------------------------------------------------------------------------

function pptCtx(): TextParseContext {
  return {
    theme: undefined,
    rels: { byId: new Map(), byType: new Map() } as unknown as TextParseContext['rels'],
    partPath: 'ppt/slides/slide1.xml',
    diagnostics: new DiagnosticCollector(),
    fonts: new Set<string>(),
  };
}

function body(bodyPr: string, inner: string, lstStyle = ''): BlockNode[] {
  const xml = parseXml(`<p:txBody xmlns:a="${A}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">${bodyPr}<a:lstStyle>${lstStyle}</a:lstStyle>${inner}</p:txBody>`, 's.xml');
  return parseTextBody(xml, pptCtx());
}

function pStyles(blocks: BlockNode[]): ParagraphStyle[] {
  return blocks.flatMap((b) => (b.kind === 'paragraph' ? [b.style] : []));
}

describe('PPTX a:lnSpc / spacing / fontAlgn', () => {
  it('parses lnSpc spcPct and spcPts', () => {
    const out = pStyles(
      body(
        '<a:bodyPr/>',
        `<a:p><a:pPr><a:lnSpc><a:spcPct val="120000"/></a:lnSpc></a:pPr><a:r><a:t>a</a:t></a:r></a:p>
         <a:p><a:pPr><a:lnSpc><a:spcPts val="1800"/></a:lnSpc></a:pPr><a:r><a:t>b</a:t></a:r></a:p>`,
      ),
    );
    expect(out[0]).toMatchObject({ lineHeightRule: 'auto', lineHeight: 1.2 });
    expect(out[1]).toMatchObject({ lineHeightRule: 'exact', lineHeightPt: 18 });
  });

  it('subtracts normAutofit lnSpcReduction and clamps at zero', () => {
    const para = (pct: number) => `<a:p><a:pPr><a:lnSpc><a:spcPct val="${pct}"/></a:lnSpc></a:pPr><a:r><a:t>a</a:t></a:r></a:p>`;
    expect(parseBodyPr(parseXml(`<a:bodyPr xmlns:a="${A}"><a:normAutofit lnSpcReduction="20000"/></a:bodyPr>`, 'b.xml')).lnSpcReductionThousandths).toBe(20000);
    expect(parseBodyPr(parseXml(`<a:bodyPr xmlns:a="${A}"><a:normAutofit lnSpcReduction="-5"/></a:bodyPr>`, 'b.xml')).lnSpcReductionThousandths).toBe(0);
    expect(parseBodyPr(undefined).lnSpcReductionThousandths).toBe(0);
    const reduced = pStyles(body('<a:bodyPr><a:normAutofit lnSpcReduction="20000"/></a:bodyPr>', para(120000) + para(10000)));
    expect(reduced[0]!.lineHeight).toBeCloseTo(1.0, 6);
    expect(reduced[1]!.lineHeight).toBe(0);
    const noAutofit = pStyles(body('<a:bodyPr><a:noAutofit/></a:bodyPr>', para(120000)));
    expect(noAutofit[0]!.lineHeight).toBeCloseTo(1.2, 6);
  });

  it('parses spcBef / spcAft in pts and as a percent of the run size', () => {
    const [p] = pStyles(
      body(
        '<a:bodyPr/>',
        `<a:p><a:pPr><a:spcBef><a:spcPts val="600"/></a:spcBef><a:spcAft><a:spcPct val="50000"/></a:spcAft></a:pPr><a:r><a:rPr sz="2000"/><a:t>a</a:t></a:r></a:p>`,
      ),
    );
    expect(p!.spaceBeforePt).toBe(6);
    expect(p!.spaceAfterPt).toBe(10);
    const [dflt] = pStyles(body('<a:bodyPr/>', `<a:p><a:pPr><a:spcBef><a:spcPct val="100000"/></a:spcBef></a:pPr><a:r><a:t>a</a:t></a:r></a:p>`));
    expect(dflt!.spaceBeforePt).toBe(18);
  });

  it('maps fontAlgn', () => {
    const algn = (v: string) => `<a:p><a:pPr fontAlgn="${v}"/><a:r><a:t>a</a:t></a:r></a:p>`;
    const out = pStyles(body('<a:bodyPr/>', ['t', 'ctr', 'base', 'b', 'auto'].map(algn).join('')));
    expect(out.map((s) => s.textVerticalAlign)).toEqual(['top', 'center', 'baseline', 'bottom', 'auto']);
  });

  it('cascades lnSpc, spcBef/spcAft and fontAlgn through lstStyle levels, paragraph overrides win', () => {
    const lst = `<a:defPPr fontAlgn="base"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc></a:defPPr>
      <a:lvl1pPr><a:spcBef><a:spcPts val="1000"/></a:spcBef></a:lvl1pPr>
      <a:lvl2pPr fontAlgn="t"><a:lnSpc><a:spcPts val="2400"/></a:lnSpc></a:lvl2pPr>`;
    const out = pStyles(
      body(
        '<a:bodyPr/>',
        `<a:p><a:r><a:t>a</a:t></a:r></a:p>
         <a:p><a:pPr lvl="1"/><a:r><a:t>b</a:t></a:r></a:p>
         <a:p><a:pPr><a:lnSpc><a:spcPct val="150000"/></a:lnSpc></a:pPr><a:r><a:t>c</a:t></a:r></a:p>`,
        lst,
      ),
    );
    expect(out[0]).toMatchObject({ lineHeightRule: 'auto', lineHeight: 0.9, spaceBeforePt: 10, textVerticalAlign: 'baseline' });
    expect(out[1]).toMatchObject({ lineHeightRule: 'exact', lineHeightPt: 24, textVerticalAlign: 'top' });
    expect(out[1]!.lineHeight).toBeUndefined();
    expect(out[2]).toMatchObject({ lineHeightRule: 'auto', lineHeight: 1.5, spaceBeforePt: 10 });
  });
});
