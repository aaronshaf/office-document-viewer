/**
 * DrawingML 2010–2022 drawing & theme extensions (MS-ODRAWXML §2.4, §2.5, §2.7, §2.12, §2.14,
 * §2.20, §2.25, §2.27, §2.34, §2.35, §2.39–§2.43):
 * `thm15`, `cdr14`, `c14`, `a15`, `pic14`, `xdr14`, `a16`, `a1611`, `adec`, `ahyp`, `aclsh`,
 * `aoe`, `asl`, `alf`, and `aif`.
 */
import { NS } from '../../xml/namespaces.js';
import { getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';

export const DML_CORE_EXT_NAMESPACES = {
  thm15: NS.thm15,
  cdr14: NS.cdr14,
  c14: NS.c14,
  a15: NS.a15,
  pic14: NS.pic14,
  xdr14: NS.xdr14,
  a16: NS.a16,
  a1611: NS.a1611,
  adec: NS.adec,
  ahyp: NS.ahyp,
  aclsh: NS.aclsh,
  aoe: NS.aoe,
  asl: NS.asl,
  alf: NS.alf,
  aif: NS.aif,
} as const;

const CORE_EXT_URIS: ReadonlySet<string> = new Set(Object.values(DML_CORE_EXT_NAMESPACES));

export function isDmlCoreExtNamespace(uri: string | null | undefined): boolean {
  return uri !== null && uri !== undefined && CORE_EXT_URIS.has(uri);
}

function findFirstByNs(root: XmlElement, ns: string, localName: string): XmlElement | undefined {
  if (root.ns === ns && root.localName === localName) return root;
  for (const c of root.children) {
    if (c.type !== 'element') continue;
    const hit = findFirstByNs(c, ns, localName);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function parseBoolFalse(el: XmlElement | undefined): boolean {
  if (el === undefined) return false;
  const raw = getAttr(el, null, 'val') ?? getAttrLocal(el, 'val');
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true';
}

function parseAttrBool(el: XmlElement, name: string, fallback = false): boolean {
  const raw = getAttr(el, null, name) ?? getAttrLocal(el, name);
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true';
}

export interface Thm15ThemeFamily {
  readonly name: string;
  readonly id: string;
  readonly vid: string;
}

/** `thm15:themeFamily` (MS-ODRAWXML §2.4.1.1, §2.4.3.1): theme name, GUID `id`, and color variant `vid`. */
export function parseThm15ThemeFamily(root: XmlElement): Thm15ThemeFamily | undefined {
  const el = findFirstByNs(root, NS.thm15, 'themeFamily');
  if (el === undefined) return undefined;
  const name = getAttr(el, null, 'name');
  const id = getAttr(el, null, 'id');
  const vid = getAttr(el, null, 'vid');
  if (name === undefined || id === undefined || vid === undefined) return undefined;
  return { name, id, vid };
}

export interface DmlContentPartExt {
  readonly namespace: 'cdr14' | 'xdr14';
  readonly rId: string;
  readonly bwMode: string;
  readonly macro?: string;
  readonly fPublished?: boolean;
  readonly xfrm?: XmlElement;
}

function parseContentPart(root: XmlElement, ns: string, tag: 'cdr14' | 'xdr14'): DmlContentPartExt | undefined {
  const el = findFirstByNs(root, ns, 'contentPart');
  if (el === undefined) return undefined;
  const rId = getAttr(el, NS.r, 'id') ?? getAttrLocal(el, 'id');
  if (rId === undefined || rId === '') return undefined;
  const bwMode = getAttr(el, null, 'bwMode') ?? 'auto';
  const nvPr = findFirstByNs(el, ns, 'nvPr');
  const macro = nvPr !== undefined ? getAttr(nvPr, null, 'macro') : undefined;
  const fPubRaw = nvPr !== undefined ? getAttr(nvPr, null, 'fPublished') : undefined;
  const fPublished = fPubRaw === '1' || fPubRaw === 'true' ? true : fPubRaw === '0' || fPubRaw === 'false' ? false : undefined;
  const xfrm = findFirstByNs(el, ns, 'xfrm') ?? findFirstByNs(el, NS.a, 'xfrm');
  return {
    namespace: tag,
    rId,
    bwMode,
    ...(macro !== undefined ? { macro } : {}),
    ...(fPublished !== undefined ? { fPublished } : {}),
    ...(xfrm !== undefined ? { xfrm } : {}),
  };
}

/** `cdr14:contentPart` (MS-ODRAWXML §2.5.1.1, §2.5.3.2, §2.5.3.3). */
export function parseCdr14ContentPart(root: XmlElement): DmlContentPartExt | undefined {
  return parseContentPart(root, NS.cdr14, 'cdr14');
}

/** `xdr14:contentPart` (MS-ODRAWXML §2.20.1.1, §2.20.3.2). */
export function parseXdr14ContentPart(root: XmlElement): DmlContentPartExt | undefined {
  return parseContentPart(root, NS.xdr14, 'xdr14');
}

export interface C14PivotOptions {
  readonly dropZonesVisible: boolean;
  readonly dropZoneFilter: boolean;
  readonly dropZoneCategories: boolean;
  readonly dropZoneData: boolean;
  readonly dropZoneSeries: boolean;
}

/**
 * `c14:pivotOptions` (MS-ODRAWXML §2.7.1.2, §2.7.3.4):
 * drop-zone toggles apply only when `chartSpace` also carries a `pivotSource` child.
 */
export function parseC14PivotOptions(chartSpace: XmlElement): C14PivotOptions | undefined {
  const hasPivotSource =
    findFirstByNs(chartSpace, NS.c, 'pivotSource') !== undefined ||
    findFirstByNs(chartSpace, NS.c14, 'pivotSource') !== undefined;
  const opts = findFirstByNs(chartSpace, NS.c14, 'pivotOptions');
  if (opts === undefined || !hasPivotSource) return undefined;
  const dropZonesVisible = parseBoolFalse(findFirstByNs(opts, NS.c14, 'dropZonesVisible'));
  return {
    dropZonesVisible,
    dropZoneFilter: dropZonesVisible && parseBoolFalse(findFirstByNs(opts, NS.c14, 'dropZoneFilter')),
    dropZoneCategories: dropZonesVisible && parseBoolFalse(findFirstByNs(opts, NS.c14, 'dropZoneCategories')),
    dropZoneData: dropZonesVisible && parseBoolFalse(findFirstByNs(opts, NS.c14, 'dropZoneData')),
    dropZoneSeries: dropZonesVisible && parseBoolFalse(findFirstByNs(opts, NS.c14, 'dropZoneSeries')),
  };
}

export interface C14PivotSourceExt {
  readonly name?: string;
  readonly fmtId?: number;
}

/** `c14:pivotSource` (MS-ODRAWXML §2.1, §2.7, §5.10): non-worksheet PivotTable source. */
export function parseC14PivotSourceExt(chartSpace: XmlElement): C14PivotSourceExt | undefined {
  const src = findFirstByNs(chartSpace, NS.c14, 'pivotSource');
  if (src === undefined) return undefined;
  const nameEl = findFirstByNs(src, NS.c, 'name');
  const fmtEl = findFirstByNs(src, NS.c, 'fmtId');
  const name = nameEl !== undefined ? textContent(nameEl).trim() : undefined;
  const fmtRaw = fmtEl !== undefined ? getAttr(fmtEl, null, 'val') : undefined;
  const fmtId = fmtRaw !== undefined ? Number.parseInt(fmtRaw, 10) : undefined;
  return {
    ...(name !== undefined && name !== '' ? { name } : {}),
    ...(fmtId !== undefined && Number.isFinite(fmtId) ? { fmtId } : {}),
  };
}

export type C14EligibleChartType = 'bar' | 'bar3D' | 'bubble' | 'line' | 'pie' | 'scatter' | 'other';

/**
 * `c14:invertSolidFillFmt` (MS-ODRAWXML §2.7.1.1, §2.7.3.3):
 * valid only on bar, bar3D, or bubble series whose `spPr` has a solid fill and without `invertIfNegative`.
 */
export function parseC14InvertSolidFillFmt(
  seriesEl: XmlElement,
  chartType: C14EligibleChartType,
): XmlElement | undefined {
  if (chartType !== 'bar' && chartType !== 'bar3D' && chartType !== 'bubble') return undefined;
  if (findFirstByNs(seriesEl, NS.c, 'invertIfNegative') !== undefined) return undefined;
  const seriesSpPr = findFirstByNs(seriesEl, NS.c, 'spPr');
  if (seriesSpPr === undefined || findFirstByNs(seriesSpPr, NS.a, 'solidFill') === undefined) {
    return undefined;
  }
  const inv = findFirstByNs(seriesEl, NS.c14, 'invertSolidFillFmt');
  if (inv === undefined) return undefined;
  const spPr = findFirstByNs(inv, NS.c14, 'spPr') ?? findFirstByNs(inv, NS.c, 'spPr');
  if (spPr === undefined || findFirstByNs(spPr, NS.a, 'solidFill') === undefined) return undefined;
  return spPr;
}

export interface C14ChartStyleResolution {
  readonly source: 'c14' | 'core';
  /** Raw `c14:style/@val` (101–148) when `c14` is active. */
  readonly extendedStyle?: number;
  /** Equivalent core `ST_Style` index (`extendedStyle - 100`, 1–48). */
  readonly coreStyle: number;
}

/**
 * `c14:style` (MS-ODRAWXML §2.7.1.3, §2.7.3.5, §2.7.4.1):
 * prefers `c14:style` (`101..148`) over core `c:style` (`1..48`), mapping `coreStyle = c14Val - 100`.
 */
export function resolveC14ExtendedChartStyle(chartSpace: XmlElement): C14ChartStyleResolution | undefined {
  const c14Style = findFirstByNs(chartSpace, NS.c14, 'style');
  if (c14Style !== undefined) {
    const raw = getAttr(c14Style, null, 'val');
    const n = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(n) && n >= 101 && n <= 148) {
      return { source: 'c14', extendedStyle: n, coreStyle: n - 100 };
    }
  }
  const coreStyle = findFirstByNs(chartSpace, NS.c, 'style');
  if (coreStyle !== undefined) {
    const raw = getAttr(coreStyle, null, 'val');
    const n = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(n) && n >= 1 && n <= 48) {
      return { source: 'core', coreStyle: n };
    }
  }
  return undefined;
}

export interface A15BackgroundPr {
  readonly bwMode?: string;
  readonly bwPure?: string;
  readonly bwNormal?: string;
  readonly targetScreenSize?: string;
}

export interface A15SignatureLine {
  readonly isSignatureLine: boolean;
  readonly id?: string;
  readonly provId?: string;
  readonly allowComments: boolean;
  readonly showSignDate: boolean;
  readonly suggestedSigner?: string;
  readonly suggestedSigner2?: string;
  readonly suggestedSignerEmail?: string;
  readonly signingInstructions?: string;
  readonly sigProvUrl?: string;
}

export interface A15Extensions {
  readonly backgroundPr?: A15BackgroundPr;
  readonly hasNonVisualGroupProps: boolean;
  readonly hasObjectPr: boolean;
  readonly signatureLine?: A15SignatureLine;
}

/** `a15` extensions (MS-ODRAWXML §2.12.1.1–§2.12.1.4, §2.12.3.1, §2.12.3.4). */
export function parseA15Extensions(root: XmlElement): A15Extensions {
  const bg = findFirstByNs(root, NS.a15, 'backgroundPr');
  let backgroundPr: A15BackgroundPr | undefined;
  if (bg !== undefined) {
    const bwMode = getAttr(bg, null, 'bwMode');
    const bwPure = getAttr(bg, null, 'bwPure');
    const bwNormal = getAttr(bg, null, 'bwNormal');
    const targetScreenSize = getAttr(bg, null, 'targetScreenSize');
    backgroundPr = {
      ...(bwMode !== undefined ? { bwMode } : {}),
      ...(bwPure !== undefined ? { bwPure } : {}),
      ...(bwNormal !== undefined ? { bwNormal } : {}),
      ...(targetScreenSize !== undefined ? { targetScreenSize } : {}),
    };
  }
  const sig = findFirstByNs(root, NS.a15, 'signatureLine');
  let signatureLine: A15SignatureLine | undefined;
  if (sig !== undefined) {
    const id = getAttr(sig, null, 'id');
    const provId = getAttr(sig, null, 'provId');
    const suggestedSigner = getAttr(sig, null, 'suggestedSigner');
    const suggestedSigner2 = getAttr(sig, null, 'suggestedSigner2');
    const suggestedSignerEmail = getAttr(sig, null, 'suggestedSignerEmail');
    const signingInstructions = getAttr(sig, null, 'signingInstructions');
    const sigProvUrl = getAttr(sig, null, 'sigProvUrl');
    signatureLine = {
      isSignatureLine: parseAttrBool(sig, 'isSignatureLine', false),
      allowComments: parseAttrBool(sig, 'allowComments', false),
      showSignDate: parseAttrBool(sig, 'showSignDate', true),
      ...(id !== undefined ? { id } : {}),
      ...(provId !== undefined ? { provId } : {}),
      ...(suggestedSigner !== undefined ? { suggestedSigner } : {}),
      ...(suggestedSigner2 !== undefined ? { suggestedSigner2 } : {}),
      ...(suggestedSignerEmail !== undefined ? { suggestedSignerEmail } : {}),
      ...(signingInstructions !== undefined ? { signingInstructions } : {}),
      ...(sigProvUrl !== undefined ? { sigProvUrl } : {}),
    };
  }
  return {
    ...(backgroundPr !== undefined ? { backgroundPr } : {}),
    hasNonVisualGroupProps: findFirstByNs(root, NS.a15, 'nonVisualGroupProps') !== undefined,
    hasObjectPr: findFirstByNs(root, NS.a15, 'objectPr') !== undefined,
    ...(signatureLine !== undefined ? { signatureLine } : {}),
  };
}

export interface Pic14PictureExtensions {
  readonly style?: XmlElement;
  readonly extLst?: XmlElement;
}

/** `pic14:style` and `pic14:extLst` (MS-ODRAWXML §2.14.1.1, §2.14.1.2). */
export function parsePic14PictureExtensions(root: XmlElement): Pic14PictureExtensions {
  const style = findFirstByNs(root, NS.pic14, 'style');
  const extLst = findFirstByNs(root, NS.pic14, 'extLst');
  return {
    ...(style !== undefined ? { style } : {}),
    ...(extLst !== undefined ? { extLst } : {}),
  };
}

export interface A16StableDrawingIds {
  readonly creationId?: string;
  readonly colId?: number;
  readonly rowId?: number;
  readonly predDERef?: string;
  readonly cxnStartId?: string;
  readonly cxnEndId?: string;
}

/** `a16` stable drawing IDs (MS-ODRAWXML §2.25.1.1–§2.25.1.5, §2.25.3.1–§2.25.3.4). */
export function parseA16StableDrawingIds(root: XmlElement): A16StableDrawingIds {
  const creationEl = findFirstByNs(root, NS.a16, 'creationId');
  const colEl = findFirstByNs(root, NS.a16, 'colId');
  const rowEl = findFirstByNs(root, NS.a16, 'rowId');
  const predEl = findFirstByNs(root, NS.a16, 'predDERef');
  const cxnEl = findFirstByNs(root, NS.a16, 'cxnDERefs');
  const creationId = creationEl !== undefined ? getAttr(creationEl, null, 'id') : undefined;
  const colRaw = colEl !== undefined ? getAttr(colEl, null, 'val') : undefined;
  const rowRaw = rowEl !== undefined ? getAttr(rowEl, null, 'val') : undefined;
  const colId = colRaw !== undefined ? Number.parseInt(colRaw, 10) : undefined;
  const rowId = rowRaw !== undefined ? Number.parseInt(rowRaw, 10) : undefined;
  const predDERef = predEl !== undefined ? getAttr(predEl, null, 'pred') : undefined;
  const cxnStartId = cxnEl !== undefined ? getAttr(cxnEl, null, 'st') : undefined;
  const cxnEndId = cxnEl !== undefined ? getAttr(cxnEl, null, 'end') : undefined;
  return {
    ...(creationId !== undefined ? { creationId } : {}),
    ...(colId !== undefined && Number.isFinite(colId) ? { colId } : {}),
    ...(rowId !== undefined && Number.isFinite(rowId) ? { rowId } : {}),
    ...(predDERef !== undefined ? { predDERef } : {}),
    ...(cxnStartId !== undefined ? { cxnStartId } : {}),
    ...(cxnEndId !== undefined ? { cxnEndId } : {}),
  };
}

/** `a1611:picAttrSrcUrl` (MS-ODRAWXML §2.27.1.1, §2.27.3.1): attribution source URL relationship id. */
export function parseA1611PicAttrSrcUrl(root: XmlElement): string | undefined {
  const el = findFirstByNs(root, NS.a1611, 'picAttrSrcUrl');
  if (el === undefined) return undefined;
  return getAttr(el, NS.r, 'id') ?? getAttrLocal(el, 'id');
}

/** `adec:decorative` (MS-ODRAWXML §2.34.1.1, §2.34.3.1): marks shape decorative for screen readers. */
export function parseAdecDecorative(root: XmlElement): boolean {
  const el = findFirstByNs(root, NS.adec, 'decorative');
  return parseBoolFalse(el);
}

export type AhypHyperlinkColorMode = 'hlink' | 'tx';

/** `ahyp:hlinkClr` (MS-ODRAWXML §2.35.1.1, §2.35.3.1, §2.35.4.1): theme `hlink` vs body `tx`. */
export function parseAhypHyperlinkColor(root: XmlElement): AhypHyperlinkColorMode | undefined {
  const el = findFirstByNs(root, NS.ahyp, 'hlinkClr');
  if (el === undefined) return undefined;
  const val = getAttr(el, null, 'val');
  return val === 'hlink' || val === 'tx' ? val : undefined;
}

export type AclshClassificationOutcome = 'none' | 'hdr' | 'ftr' | 'watermark';

/** `aclsh:classification` (MS-ODRAWXML §2.39.1.1, §2.39.3.1, §2.39.4.1). */
export function parseAclshClassification(root: XmlElement): AclshClassificationOutcome | undefined {
  const el = findFirstByNs(root, NS.aclsh, 'classification');
  if (el === undefined) return undefined;
  const val = getAttr(el, null, 'classificationOutcomeType') ?? getAttrLocal(el, 'classificationOutcomeType');
  return val === 'none' || val === 'hdr' || val === 'ftr' || val === 'watermark' ? val : undefined;
}

export interface ModernCanvasEmbeds {
  readonly oembed?: {
    readonly oEmbedUrl: string;
    readonly mediaType: string;
    readonly picLocksAutoForOEmbed: boolean;
  };
  readonly scriptLinkUrl?: string;
  readonly liveFeedBackground?: 'Normal' | 'Removed' | 'Blur' | 'Custom';
  readonly imageFormula?: string;
}

/** `aoe:oembed`, `asl:scriptLink`, `alf:liveFeedProps`, `aif:imageFormula` (MS-ODRAWXML §2.40–§2.43). */
export function parseModernCanvasEmbeds(root: XmlElement): ModernCanvasEmbeds {
  const oembedEl = findFirstByNs(root, NS.aoe, 'oembed');
  let oembed: ModernCanvasEmbeds['oembed'];
  if (oembedEl !== undefined) {
    const oEmbedUrl = getAttr(oembedEl, null, 'oEmbedUrl');
    const mediaType = getAttr(oembedEl, null, 'mediaType');
    if (oEmbedUrl !== undefined && mediaType !== undefined) {
      oembed = {
        oEmbedUrl,
        mediaType,
        picLocksAutoForOEmbed: parseAttrBool(oembedEl, 'picLocksAutoForOEmbed', false),
      };
    }
  }
  const scriptEl = findFirstByNs(root, NS.asl, 'scriptLink');
  const scriptLinkUrl = scriptEl !== undefined ? getAttr(scriptEl, null, 'val') : undefined;

  const liveEl = findFirstByNs(root, NS.alf, 'liveFeedProps');
  let liveFeedBackground: ModernCanvasEmbeds['liveFeedBackground'];
  if (liveEl !== undefined) {
    const bgProps = findFirstByNs(liveEl, NS.alf, 'backgroundProps');
    if (bgProps !== undefined) {
      for (const c of bgProps.children) {
        if (c.type !== 'element') continue;
        if (c.localName === 'Normal' || c.localName === 'Removed' || c.localName === 'Blur' || c.localName === 'Custom') {
          liveFeedBackground = c.localName;
          break;
        }
      }
    }
  }

  const imgFormulaEl = findFirstByNs(root, NS.aif, 'imageFormula');
  const imageFormula = imgFormulaEl !== undefined ? getAttr(imgFormulaEl, null, 'formula') : undefined;

  return {
    ...(oembed !== undefined ? { oembed } : {}),
    ...(scriptLinkUrl !== undefined ? { scriptLinkUrl } : {}),
    ...(liveFeedBackground !== undefined ? { liveFeedBackground } : {}),
    ...(imageFormula !== undefined ? { imageFormula } : {}),
  };
}
