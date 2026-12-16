/**
 * MS-DOCX Word 2010–2026 extensions: settings, SDT, conflicts, numbering, comments,
 * text effects, and 2015–2026 namespaces (`w14` / `w15` / `w16*`).
 */

import type { RunStyle } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import {
  childElements,
  firstChild,
  getAttr,
  getAttrLocal,
  parseXml,
  type XmlAttr,
  type XmlElement,
  type XmlNode,
} from '../../xml/parser.js';
import { dmlAngleToDeg, dmlFixedPercentToRatio, emuToPt, parseOnOffToken } from '../ooxml/units.js';
import { wAttr } from '../ooxml/wml.js';
import { isValidW14ParaId } from './modern.js';

type MutableEl = XmlElement & { children: XmlNode[]; attrs: XmlAttr[]; ns: string | null; localName: string; prefix: string; qname: string };
type MutableAttr = XmlAttr & { value: string };

/** MS-DOCX reactions extension URI (MS-OREACTXML). */
export const W16_REACTIONS_URI = '{CE6994B0-6A32-4C9F-8C6B-6E91EDA988CE}';

/** Spec lexical form of `ST_Guid`: braced, uppercase, 8-4-4-4-12. */
export const ST_GUID_RE = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/;

const ST_GUID_ANY_CASE = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;

const CUSTOM_XML_CONFLICT_RANGES = new Set([
  'customXmlConflictInsRangeStart',
  'customXmlConflictInsRangeEnd',
  'customXmlConflictDelRangeStart',
  'customXmlConflictDelRangeEnd',
]);

const TRACKED_CHANGE_NAMES = new Set(['ins', 'del', 'moveTo', 'moveFrom', 'rPrChange', 'pPrChange', 'sectPrChange']);

export const ST_COMPOUND_LINE = ['sng', 'dbl', 'thickThin', 'thinThick', 'tri'] as const;
export type STCompoundLine = (typeof ST_COMPOUND_LINE)[number];

export const ST_LINE_CAP = ['rnd', 'sq', 'flat'] as const;
export type STLineCap = (typeof ST_LINE_CAP)[number];

export const ST_PEN_ALIGNMENT = ['ctr', 'in'] as const;
export type STPenAlignment = (typeof ST_PEN_ALIGNMENT)[number];

export const ST_RECT_ALIGNMENT = ['none', 'tl', 't', 'tr', 'l', 'ctr', 'r', 'bl', 'b', 'br'] as const;
export type STRectAlignment = (typeof ST_RECT_ALIGNMENT)[number];

export const ST_SDT_APPEARANCE = ['boundingBox', 'tags', 'hidden'] as const;
export type STSdtAppearance = (typeof ST_SDT_APPEARANCE)[number];

const BELOW_W14 = 0x8000_0000;
const BELOW_DURABLE = 0x7fff_ffff;

function attr(el: XmlElement | undefined, localName: string, ns?: string): string | undefined {
  if (el === undefined) return undefined;
  if (ns !== undefined) {
    const named = getAttr(el, ns, localName);
    if (named !== undefined) return named;
  }
  return getAttrLocal(el, localName);
}

function onOff(raw: string | undefined, defaultWhenBare?: boolean): boolean | undefined {
  if (raw === undefined) return defaultWhenBare;
  const parsed = parseOnOffToken(raw);
  return parsed === null ? defaultWhenBare : parsed;
}

function onOffElement(el: XmlElement | undefined): boolean | undefined {
  if (el === undefined) return undefined;
  return onOff(attr(el, 'val'), true);
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback?: T): T | undefined {
  if (value !== undefined && (allowed as readonly string[]).includes(value)) return value as T;
  return fallback;
}

function extChild(el: XmlElement | undefined, ns: string, localName: string): XmlElement | undefined {
  if (el === undefined) return undefined;
  return firstChild(el, ns, localName) ?? firstChild(el, null, localName);
}

function extChildren(el: XmlElement | undefined, ns: string, localName: string): XmlElement[] {
  if (el === undefined) return [];
  const named = childElements(el, ns, localName);
  if (named.length > 0) return named;
  return childElements(el, null, localName);
}

function parseIntLike(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseUnsigned(raw: string | undefined): number | undefined {
  const n = parseIntLike(raw);
  return n !== undefined && n >= 0 ? n : undefined;
}

/** Parses `ST_LongHexNumber` (1–8 hex digits). */
export function parseLongHexNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (!/^[0-9a-fA-F]{1,8}$/.test(t)) return undefined;
  return Number.parseInt(t, 16) >>> 0;
}

export function isValidW14LongHexRange(value: number): boolean {
  return value > 0 && value < BELOW_W14;
}

export function isValidDurableLongHexRange(value: number): boolean {
  return value > 0 && value < BELOW_DURABLE;
}

/** Hex form of a validated `ST_LongHexNumber` in the w14 paraId / docId range. */
export function formatLongHex8(value: number): string {
  return (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function isCanonicalStGuid(raw: string): boolean {
  return ST_GUID_RE.test(raw);
}

/** Accepts braced GUIDs of any hex case and returns the uppercase canonical `ST_Guid`. */
export function parseStGuid(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (!ST_GUID_ANY_CASE.test(t)) return undefined;
  return t.toUpperCase();
}

/**
 * Numbering `w16cid:durableId`: hex `ST_LongHexNumber` (typically 8 digits) or decimal `ST_DecimalNumber`.
 * Range is `(0, 0x7FFFFFFF)`.
 */
export function parseNumberingDurableId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (t === '') return undefined;
  if (/^[0-9a-fA-F]{8}$/.test(t) || /[a-fA-F]/.test(t)) {
    const n = parseLongHexNumber(t);
    if (n !== undefined && isValidDurableLongHexRange(n)) return formatLongHex8(n);
    return undefined;
  }
  if (/^\d+$/.test(t)) {
    const n = Number.parseInt(t, 10);
    if (Number.isSafeInteger(n) && isValidDurableLongHexRange(n)) return formatLongHex8(n);
  }
  const hex = parseLongHexNumber(t);
  if (hex !== undefined && isValidDurableLongHexRange(hex)) return formatLongHex8(hex);
  return undefined;
}

export function parseW14DocId(raw: string | undefined): string | undefined {
  const n = parseLongHexNumber(raw);
  if (n === undefined || !isValidW14LongHexRange(n)) return undefined;
  return formatLongHex8(n);
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

/**
 * `ST_CalendarType` with the MS-DOCX `umalqura` extension. Unknown values pass through;
 * when the Choice branch is not understood, callers should take the `hijri` Fallback.
 */
export function resolveCalendarType(raw: string | undefined, options?: { readonly fallback?: string }): string | undefined {
  if (raw === undefined || raw === '') return options?.fallback;
  if (raw === 'umalqura') return 'umalqura';
  return raw;
}

export function umAlQuraFallbackCalendar(): 'hijri' {
  return 'hijri';
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** Prefers `w16du:dateUtc` (UTC) over `w:date` on tracked-change markup. */
export function resolveRevisionDate(el: XmlElement | undefined): string | undefined {
  if (el === undefined) return undefined;
  const utc = attr(el, 'dateUtc', NS.w16du);
  if (utc !== undefined && utc !== '') return utc;
  const date = attr(el, 'date', NS.w);
  return date !== undefined && date !== '' ? date : undefined;
}

function applyDateUtcOverDate(el: XmlElement): void {
  const utc = attr(el, 'dateUtc', NS.w16du);
  if (utc === undefined || utc === '') return;
  const attrs = (el as MutableEl).attrs;
  const existing = attrs.find((a) => a.localName === 'date' && (a.ns === NS.w || a.ns === null));
  if (existing !== undefined) {
    (existing as MutableAttr).value = utc;
    return;
  }
  attrs.push({ ns: NS.w, localName: 'date', prefix: 'w', qname: 'w:date', value: utc });
}

function renameToWml(el: XmlElement, localName: string): XmlElement {
  const mut = el as MutableEl;
  mut.ns = NS.w;
  mut.localName = localName;
  mut.prefix = 'w';
  mut.qname = `w:${localName}`;
  return mut;
}

/**
 * Rewrites `w14:conflictIns` / `w14:conflictDel` to ordinary `w:ins` / `w:del`, drops custom XML
 * conflict range markers, and copies `w16du:dateUtc` onto `w:date` so existing tracked-change
 * readers prefer UTC without needing per-call-site changes.
 */
export function applyWordExtensionMarkup(root: XmlElement): void {
  const visit = (el: XmlElement): void => {
    if (
      (el.ns === NS.w && TRACKED_CHANGE_NAMES.has(el.localName)) ||
      (el.ns === NS.w14 && (el.localName === 'conflictIns' || el.localName === 'conflictDel'))
    ) {
      applyDateUtcOverDate(el);
    }
    const next: XmlNode[] = [];
    for (const child of el.children) {
      if (child.type !== 'element') {
        next.push(child);
        continue;
      }
      if (child.ns === NS.w14 && CUSTOM_XML_CONFLICT_RANGES.has(child.localName)) continue;
      if (child.ns === NS.w14 && (child.localName === 'conflictIns' || child.localName === 'conflictDel')) {
        const renamed = renameToWml(child, child.localName === 'conflictIns' ? 'ins' : 'del');
        applyDateUtcOverDate(renamed);
        visit(renamed);
        next.push(renamed);
        continue;
      }
      visit(child);
      next.push(child);
    }
    (el as MutableEl).children = next;
  };
  visit(root);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type HyphenationTrackBottom = 'allow' | 'moveWord' | 'moveLine';

export interface DocxSettingsExtensions {
  readonly chartTrackingRefBased?: boolean;
  readonly w15DocId?: string;
  readonly w14DocId?: string;
  readonly conflictMode?: boolean;
  readonly discardImageEditingData?: boolean;
  readonly defaultImageDpi?: number;
  /** DPI cap is ignored when an image sets `useLocalDpi` or `doNotAutoCompressPictures` is on. */
  readonly defaultImageDpiExemptions: readonly ['useLocalDpi', 'doNotAutoCompressPictures'];
  readonly doNotAutoCompressPictures?: boolean;
  readonly allowTextAfterFloatingTableBreak?: boolean;
  readonly allowHyphenationAtTrackBottom: boolean;
  readonly useWord2013TrackBottomHyphenation: boolean;
  readonly hyphenationTrackBottom: HyphenationTrackBottom;
  readonly usePre2018iOSMacLayout?: boolean;
}

function compatSetting(compat: XmlElement | undefined, name: string): string | undefined {
  if (compat === undefined) return undefined;
  let found: string | undefined;
  for (const setting of childElements(compat, NS.w, 'compatSetting')) {
    if (wAttr(setting, 'name') !== name) continue;
    found = wAttr(setting, 'val');
  }
  return found;
}

function compatOnOff(compat: XmlElement | undefined, name: string, defaultValue: boolean): boolean {
  const raw = compatSetting(compat, name);
  if (raw === undefined) return defaultValue;
  return onOff(raw, defaultValue) ?? defaultValue;
}

function compatOnOffOptional(compat: XmlElement | undefined, name: string): boolean | undefined {
  const raw = compatSetting(compat, name);
  if (raw === undefined) return undefined;
  return onOff(raw);
}

/**
 * Reads `w15:chartTrackingRefBased`, `w15:docId`, `w14:docId` / `conflictMode` /
 * `discardImageEditingData` / `defaultImageDpi`, and the MS-DOCX `w:compatSetting` rows.
 */
export function parseDocxSettingsExtensions(settingsRoot: XmlElement | undefined): DocxSettingsExtensions {
  const empty: DocxSettingsExtensions = {
    defaultImageDpiExemptions: ['useLocalDpi', 'doNotAutoCompressPictures'],
    allowHyphenationAtTrackBottom: false,
    useWord2013TrackBottomHyphenation: true,
    hyphenationTrackBottom: 'moveLine',
  };
  if (settingsRoot === undefined) return empty;

  const chartTrackingRefBased = onOffElement(extChild(settingsRoot, NS.w15, 'chartTrackingRefBased'));
  const w15DocId = parseStGuid(attr(extChild(settingsRoot, NS.w15, 'docId'), 'val', NS.w15) ?? attr(extChild(settingsRoot, NS.w15, 'docId'), 'val'));
  const w14DocId = parseW14DocId(attr(extChild(settingsRoot, NS.w14, 'docId'), 'val', NS.w14) ?? attr(extChild(settingsRoot, NS.w14, 'docId'), 'val'));
  const conflictMode = onOffElement(extChild(settingsRoot, NS.w14, 'conflictMode'));
  const discardImageEditingData = onOffElement(extChild(settingsRoot, NS.w14, 'discardImageEditingData'));
  const dpiEl = extChild(settingsRoot, NS.w14, 'defaultImageDpi');
  const dpiRaw = attr(dpiEl, 'val', NS.w14) ?? attr(dpiEl, 'val');
  const defaultImageDpi = parseIntLike(dpiRaw);
  const doNotAutoCompressPictures = onOffElement(extChild(settingsRoot, NS.w, 'doNotAutoCompressPictures') ?? firstChild(settingsRoot, NS.w, 'doNotAutoCompressPictures'));

  const compat = firstChild(settingsRoot, NS.w, 'compat');
  const allowTextAfterFloatingTableBreak = compatOnOffOptional(compat, 'allowTextAfterFloatingTableBreak');
  const allowHyphenationAtTrackBottom = compatOnOff(compat, 'allowHyphenationAtTrackBottom', false);
  // Evaluated only when allowHyphenationAtTrackBottom is false; absent acts as true.
  const useWord2013TrackBottomHyphenation = compatOnOff(compat, 'useWord2013TrackBottomHyphenation', true);
  const usePre2018iOSMacLayout = compatOnOffOptional(compat, 'usePre2018iOSMacLayout');

  const hyphenationTrackBottom: HyphenationTrackBottom = allowHyphenationAtTrackBottom
    ? 'allow'
    : useWord2013TrackBottomHyphenation
      ? 'moveLine'
      : 'moveWord';

  return {
    defaultImageDpiExemptions: ['useLocalDpi', 'doNotAutoCompressPictures'],
    allowHyphenationAtTrackBottom,
    useWord2013TrackBottomHyphenation,
    hyphenationTrackBottom,
    ...(chartTrackingRefBased !== undefined ? { chartTrackingRefBased } : {}),
    ...(w15DocId !== undefined ? { w15DocId } : {}),
    ...(w14DocId !== undefined ? { w14DocId } : {}),
    ...(conflictMode !== undefined ? { conflictMode } : {}),
    ...(discardImageEditingData !== undefined ? { discardImageEditingData } : {}),
    ...(defaultImageDpi !== undefined ? { defaultImageDpi } : {}),
    ...(doNotAutoCompressPictures !== undefined ? { doNotAutoCompressPictures } : {}),
    ...(allowTextAfterFloatingTableBreak !== undefined ? { allowTextAfterFloatingTableBreak } : {}),
    ...(usePre2018iOSMacLayout !== undefined ? { usePre2018iOSMacLayout } : {}),
  };
}

/** `defaultImageDpi` applies unless an image has `useLocalDpi` or the document forbids auto-compress. */
export function shouldApplyDefaultImageDpi(settings: DocxSettingsExtensions, imageUseLocalDpi: boolean): boolean {
  if (settings.defaultImageDpi === undefined) return false;
  if (imageUseLocalDpi) return false;
  if (settings.doNotAutoCompressPictures === true) return false;
  return true;
}

// ---------------------------------------------------------------------------
// SDT
// ---------------------------------------------------------------------------

export interface SdtDataBindingExt {
  readonly storeItemID?: string;
  readonly xpath?: string;
  readonly prefixMappings?: string;
  readonly storeItemChecksum?: string;
  /** True when the binding is `w15:dataBinding` on a rich-text control. */
  readonly richText: boolean;
}

export interface SdtRepeatingSection {
  readonly sectionTitle?: string;
  readonly doNotAllowInsertDeleteSection?: boolean;
}

export interface SdtCheckboxExt {
  readonly checked: boolean;
  readonly checkedState?: string;
  readonly uncheckedState?: string;
}

export interface SdtExtensions {
  readonly checkbox?: SdtCheckboxExt;
  readonly entityPicker?: boolean;
  readonly repeatingSection?: SdtRepeatingSection;
  readonly repeatingSectionItem?: boolean;
  readonly appearance?: STSdtAppearance;
  readonly color?: string;
  readonly dataBinding?: SdtDataBindingExt;
  readonly webExtensionCreated?: boolean;
  readonly webExtensionLinked?: boolean;
  readonly storeItemChecksum?: string;
  readonly formattingAllowed?: boolean;
}

function parseBindingEl(el: XmlElement, richText: boolean): SdtDataBindingExt {
  const storeItemID = attr(el, 'storeItemID', NS.w) ?? attr(el, 'storeItemID', NS.w15) ?? attr(el, 'storeItemID');
  const xpath = attr(el, 'xpath', NS.w) ?? attr(el, 'xpath', NS.w15) ?? attr(el, 'xpath');
  const prefixMappings = attr(el, 'prefixMappings', NS.w) ?? attr(el, 'prefixMappings', NS.w15) ?? attr(el, 'prefixMappings');
  const storeItemChecksum = attr(el, 'storeItemChecksum', NS.w16sdtdh) ?? attr(el, 'storeItemChecksum');
  return {
    richText,
    ...(storeItemID !== undefined ? { storeItemID } : {}),
    ...(xpath !== undefined ? { xpath } : {}),
    ...(prefixMappings !== undefined ? { prefixMappings } : {}),
    ...(storeItemChecksum !== undefined ? { storeItemChecksum } : {}),
  };
}

function sdtVal(el: XmlElement | undefined): string | undefined {
  return attr(el, 'val', NS.w15) ?? attr(el, 'val', NS.w14) ?? attr(el, 'val');
}

function w14Checked(checkbox: XmlElement): boolean {
  const checked = extChild(checkbox, NS.w14, 'checked');
  if (checked === undefined) return false;
  return onOff(attr(checked, 'val', NS.w14) ?? attr(checked, 'val'), true) === true;
}

function glyphOf(el: XmlElement | undefined): string | undefined {
  if (el === undefined) return undefined;
  return attr(el, 'val', NS.w14) ?? attr(el, 'val');
}

/** Parses `w:sdtPr` MS-DOCX children (`w14` / `w15` / `w16sdtdh` / `w16sdtfl`). */
export function parseSdtExtensions(sdtPr: XmlElement | undefined): SdtExtensions {
  if (sdtPr === undefined) return {};

  const checkboxEl = extChild(sdtPr, NS.w14, 'checkbox');
  const checkedState = checkboxEl === undefined ? undefined : glyphOf(extChild(checkboxEl, NS.w14, 'checkedState'));
  const uncheckedState = checkboxEl === undefined ? undefined : glyphOf(extChild(checkboxEl, NS.w14, 'uncheckedState'));
  const checkbox: SdtCheckboxExt | undefined =
    checkboxEl === undefined
      ? undefined
      : {
          checked: w14Checked(checkboxEl),
          ...(checkedState !== undefined ? { checkedState } : {}),
          ...(uncheckedState !== undefined ? { uncheckedState } : {}),
        };

  const entityPicker = extChild(sdtPr, NS.w14, 'entityPicker') !== undefined;

  const repeating = extChild(sdtPr, NS.w15, 'repeatingSection');
  const sectionTitle = repeating === undefined ? undefined : sdtVal(extChild(repeating, NS.w15, 'sectionTitle'));
  const lockItems = repeating === undefined ? undefined : onOffElement(extChild(repeating, NS.w15, 'doNotAllowInsertDeleteSection'));
  const repeatingSection: SdtRepeatingSection | undefined =
    repeating === undefined
      ? undefined
      : {
          ...(sectionTitle !== undefined ? { sectionTitle } : {}),
          ...(lockItems !== undefined ? { doNotAllowInsertDeleteSection: lockItems } : {}),
        };

  const repeatingSectionItem = extChild(sdtPr, NS.w15, 'repeatingSectionItem') !== undefined;
  const appearance = oneOf(sdtVal(extChild(sdtPr, NS.w15, 'appearance')), ST_SDT_APPEARANCE);
  const colorRaw = sdtVal(extChild(sdtPr, NS.w15, 'color'));
  const color = colorRaw === undefined ? undefined : sanitizeCssColor(colorRaw);

  const w15Bind = extChild(sdtPr, NS.w15, 'dataBinding');
  const wBind = firstChild(sdtPr, NS.w, 'dataBinding');
  const dataBinding =
    w15Bind !== undefined ? parseBindingEl(w15Bind, true) : wBind !== undefined ? parseBindingEl(wBind, false) : undefined;
  const storeItemChecksum =
    dataBinding?.storeItemChecksum ??
    attr(wBind, 'storeItemChecksum', NS.w16sdtdh) ??
    attr(w15Bind, 'storeItemChecksum', NS.w16sdtdh);

  const created = onOffElement(extChild(sdtPr, NS.w15, 'webExtensionCreated'));
  const linkedEl =
    extChild(sdtPr, NS.w15, 'webExtensionLinked') ?? extChild(sdtPr, NS.w15, 'webExtensionsLinked');
  const linked = onOffElement(linkedEl);
  // When both are present, webExtensionCreated governs and the linked flag is ignored.
  const webExtensionCreated = created;
  const webExtensionLinked = created !== undefined ? undefined : linked;

  const formattingEl = extChild(sdtPr, NS.w16sdtfl, 'formattingAllowed');
  const formattingAllowed =
    onOffElement(formattingEl) ??
    onOff(attr(sdtPr, 'formattingAllowed', NS.w16sdtfl) ?? attr(firstChild(sdtPr, NS.w, 'lock'), 'formattingAllowed', NS.w16sdtfl));

  return {
    ...(checkbox !== undefined ? { checkbox } : {}),
    ...(entityPicker ? { entityPicker: true } : {}),
    ...(repeatingSection !== undefined ? { repeatingSection } : {}),
    ...(repeatingSectionItem ? { repeatingSectionItem: true } : {}),
    ...(appearance !== undefined ? { appearance } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(dataBinding !== undefined ? { dataBinding } : {}),
    ...(webExtensionCreated !== undefined ? { webExtensionCreated } : {}),
    ...(webExtensionLinked !== undefined ? { webExtensionLinked } : {}),
    ...(storeItemChecksum !== undefined ? { storeItemChecksum } : {}),
    ...(formattingAllowed !== undefined ? { formattingAllowed } : {}),
  };
}

/**
 * Unescapes a rich-text `w15:dataBinding` payload (a flattened WordprocessingML document stored as
 * an escaped string). Already-decoded XML is returned unchanged.
 */
export function unescapeRichTextDataBinding(escapedXml: string): string {
  return escapedXml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Parses an unescaped rich-text WML fragment into a document root (or a wrapper root). */
export function parseRichTextBindingFragment(unescapedXml: string): XmlElement | undefined {
  const trimmed = unescapedXml.trim();
  if (trimmed === '') return undefined;
  try {
    return parseXml(trimmed);
  } catch {
    try {
      return parseXml(`<w:sdtContent xmlns:w="${NS.w}">${trimmed}</w:sdtContent>`);
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// MsoCrc32Compute (storeItemChecksum)
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | undefined;

function msoCrc32Table(): Uint32Array {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  return crcTable;
}

/** Office `MsoCrc32Compute`: IEEE CRC-32 table, seed 0, no bitwise complement. */
export function computeMsoCrc32(bytes: Uint8Array, seed = 0): number {
  const table = msoCrc32Table();
  let crc = seed >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return crc;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64[a >> 2]!;
    out += BASE64[((a & 3) << 4) | (b >> 4)]!;
    out += i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)]! : '=';
    out += i + 2 < bytes.length ? BASE64[c & 63]! : '=';
  }
  return out;
}

/** Base64 of the little-endian 4-byte `MsoCrc32Compute` over `bytes`. */
export function computeMsoCrc32Base64(bytes: Uint8Array): string {
  const crc = computeMsoCrc32(bytes);
  const buf = new Uint8Array(4);
  buf[0] = crc & 0xff;
  buf[1] = (crc >>> 8) & 0xff;
  buf[2] = (crc >>> 16) & 0xff;
  buf[3] = (crc >>> 24) & 0xff;
  return bytesToBase64(buf);
}

export function storeItemChecksumMatches(checksum: string, partBytes: Uint8Array): boolean {
  return checksum === computeMsoCrc32Base64(partBytes);
}

// ---------------------------------------------------------------------------
// w14 text effects
// ---------------------------------------------------------------------------

export interface W14Color {
  readonly srgb?: string;
  readonly scheme?: string;
}

export interface W14Glow {
  readonly rad: number;
  readonly color?: W14Color;
}

export interface W14Shadow {
  readonly color?: W14Color;
  readonly blurRad: number;
  readonly dist: number;
  readonly dir: number;
  readonly sx: number;
  readonly sy: number;
  readonly kx: number;
  readonly ky: number;
  readonly algn: STRectAlignment;
}

export interface W14Reflection {
  readonly blurRad: number;
  readonly stA: number;
  readonly stPos: number;
  readonly endA: number;
  readonly endPos: number;
  readonly dist: number;
  readonly dir: number;
  readonly fadeDir: number;
  readonly sx: number;
  readonly sy: number;
  readonly kx: number;
  readonly ky: number;
  readonly algn: STRectAlignment;
}

export interface W14GradientStop {
  readonly pos: number;
  readonly color?: W14Color;
}

export interface W14Fill {
  readonly kind: 'noFill' | 'solid' | 'grad';
  readonly color?: W14Color;
  readonly stops?: readonly W14GradientStop[];
  readonly linAngle?: number;
  readonly linScaled?: boolean;
  readonly path?: string;
}

export interface W14TextOutline {
  readonly w?: number;
  readonly cap: STLineCap;
  readonly cmpd: STCompoundLine;
  readonly algn: STPenAlignment;
  readonly fill?: W14Fill;
  readonly prstDash?: string;
  readonly join: 'round' | 'bevel' | 'miter';
}

export interface W14Scene3d {
  readonly cameraPrst?: string;
  readonly lightRig?: string;
  readonly lightDir?: string;
  readonly rotLat?: number;
  readonly rotLon?: number;
  readonly rotRev?: number;
}

export interface W14Bevel {
  readonly w: number;
  readonly h: number;
  readonly prst: string;
}

export interface W14Props3d {
  readonly bevelT?: W14Bevel;
  readonly bevelB?: W14Bevel;
  readonly extrusionClr?: W14Color;
  readonly contourClr?: W14Color;
  readonly extrusionH: number;
  readonly contourW: number;
  readonly prstMaterial: string;
}

export interface W14TextEffects {
  readonly glow?: W14Glow;
  readonly shadow?: W14Shadow;
  readonly reflection?: W14Reflection;
  readonly textFill?: W14Fill;
  readonly textOutline?: W14TextOutline;
  readonly scene3d?: W14Scene3d;
  readonly props3d?: W14Props3d;
}

function coordAttr(el: XmlElement, name: string, fallback = 0): number {
  const n = parseIntLike(attr(el, name, NS.w14) ?? attr(el, name));
  return n !== undefined && n >= 0 ? n : fallback;
}

function percentAttr(el: XmlElement, name: string, fallback = 0): number {
  const raw = attr(el, name, NS.w14) ?? attr(el, name);
  if (raw === undefined) return fallback;
  const ratio = dmlFixedPercentToRatio(raw);
  return ratio !== undefined ? ratio : fallback;
}

function parseW14Color(holder: XmlElement | undefined): W14Color | undefined {
  if (holder === undefined) return undefined;
  const srgbEl = extChild(holder, NS.w14, 'srgbClr');
  const schemeEl = extChild(holder, NS.w14, 'schemeClr');
  const srgbRaw = attr(srgbEl, 'val', NS.w14) ?? attr(srgbEl, 'val');
  const srgb = srgbRaw === undefined ? undefined : sanitizeCssColor(srgbRaw);
  const scheme = attr(schemeEl, 'val', NS.w14) ?? attr(schemeEl, 'val');
  if (srgb === undefined && (scheme === undefined || scheme === '')) return undefined;
  return {
    ...(srgb !== undefined ? { srgb } : {}),
    ...(scheme !== undefined && scheme !== '' ? { scheme } : {}),
  };
}

function parseFill(el: XmlElement | undefined, emptyIsSolidBlack: boolean): W14Fill | undefined {
  if (el === undefined) return undefined;
  if (extChild(el, NS.w14, 'noFill') !== undefined) return { kind: 'noFill' };
  const solid = extChild(el, NS.w14, 'solidFill');
  if (solid !== undefined) {
    const color = parseW14Color(solid);
    return { kind: 'solid', ...(color !== undefined ? { color } : {}) };
  }
  const grad = extChild(el, NS.w14, 'gradFill');
  if (grad !== undefined) {
    const gsLst = extChild(grad, NS.w14, 'gsLst');
    const stops: W14GradientStop[] = [];
    for (const gs of extChildren(gsLst, NS.w14, 'gs')) {
      const posRaw = attr(gs, 'pos', NS.w14) ?? attr(gs, 'pos');
      const pos = posRaw === undefined ? 0 : (dmlFixedPercentToRatio(posRaw) ?? 0);
      const stopColor = parseW14Color(gs);
      stops.push({ pos, ...(stopColor !== undefined ? { color: stopColor } : {}) });
    }
    const lin = extChild(grad, NS.w14, 'lin');
    const path = extChild(grad, NS.w14, 'path');
    const linAngle = lin === undefined ? 0 : coordAttr(lin, 'ang', 0);
    const linScaled = lin === undefined ? false : onOff(attr(lin, 'scaled', NS.w14) ?? attr(lin, 'scaled'), false) === true;
    return {
      kind: 'grad',
      ...(stops.length > 0 ? { stops } : {}),
      ...(path === undefined ? { linAngle, linScaled } : { path: attr(path, 'path', NS.w14) ?? attr(path, 'path') ?? 'shape' }),
    };
  }
  if (emptyIsSolidBlack && el.children.every((c) => c.type !== 'element')) {
    return { kind: 'solid', color: { srgb: '#000000' } };
  }
  return undefined;
}

function parseBevel(el: XmlElement | undefined): W14Bevel | undefined {
  if (el === undefined) return undefined;
  return {
    w: coordAttr(el, 'w', 0),
    h: coordAttr(el, 'h', 0),
    prst: attr(el, 'prst', NS.w14) ?? attr(el, 'prst') ?? 'circle',
  };
}

function parseShadowLike(el: XmlElement): Omit<W14Shadow, 'color'> {
  return {
    blurRad: coordAttr(el, 'blurRad', 0),
    dist: coordAttr(el, 'dist', 0),
    dir: coordAttr(el, 'dir', 0),
    sx: percentAttr(el, 'sx', 0),
    sy: percentAttr(el, 'sy', 0),
    kx: coordAttr(el, 'kx', 0),
    ky: coordAttr(el, 'ky', 0),
    algn: oneOf(attr(el, 'algn', NS.w14) ?? attr(el, 'algn'), ST_RECT_ALIGNMENT, 'none') ?? 'none',
  };
}

export function validateCompoundLine(raw: string | undefined): STCompoundLine | undefined {
  return oneOf(raw, ST_COMPOUND_LINE);
}
export function validateLineCap(raw: string | undefined): STLineCap | undefined {
  return oneOf(raw, ST_LINE_CAP);
}
export function validatePenAlignment(raw: string | undefined): STPenAlignment | undefined {
  return oneOf(raw, ST_PEN_ALIGNMENT);
}
export function validateRectAlignment(raw: string | undefined): STRectAlignment | undefined {
  return oneOf(raw, ST_RECT_ALIGNMENT);
}

/** Parses `w14:glow` / `shadow` / `reflection` / `textFill` / `textOutline` / `scene3d` / `props3d` on `w:rPr`. */
export function parseW14TextEffects(rPr: XmlElement | undefined): W14TextEffects | undefined {
  if (rPr === undefined) return undefined;
  const glowEl = extChild(rPr, NS.w14, 'glow');
  const shadowEl = extChild(rPr, NS.w14, 'shadow');
  const reflectionEl = extChild(rPr, NS.w14, 'reflection');
  const fillEl = extChild(rPr, NS.w14, 'textFill');
  const outlineEl = extChild(rPr, NS.w14, 'textOutline');
  const sceneEl = extChild(rPr, NS.w14, 'scene3d');
  const propsEl = extChild(rPr, NS.w14, 'props3d');
  if (
    glowEl === undefined &&
    shadowEl === undefined &&
    reflectionEl === undefined &&
    fillEl === undefined &&
    outlineEl === undefined &&
    sceneEl === undefined &&
    propsEl === undefined
  ) {
    return undefined;
  }

  const glowColor = glowEl === undefined ? undefined : parseW14Color(glowEl);
  const glow: W14Glow | undefined =
    glowEl === undefined ? undefined : { rad: coordAttr(glowEl, 'rad', 0), ...(glowColor !== undefined ? { color: glowColor } : {}) };

  const shadowColor = shadowEl === undefined ? undefined : parseW14Color(shadowEl);
  const shadow: W14Shadow | undefined =
    shadowEl === undefined
      ? undefined
      : { ...parseShadowLike(shadowEl), ...(shadowColor !== undefined ? { color: shadowColor } : {}) };

  const reflection: W14Reflection | undefined =
    reflectionEl === undefined
      ? undefined
      : {
          ...parseShadowLike(reflectionEl),
          stA: percentAttr(reflectionEl, 'stA', 0),
          stPos: percentAttr(reflectionEl, 'stPos', 0),
          endA: percentAttr(reflectionEl, 'endA', 0),
          endPos: percentAttr(reflectionEl, 'endPos', 0),
          fadeDir: coordAttr(reflectionEl, 'fadeDir', 0),
        };

  const textFill = parseFill(fillEl, true);

  let textOutline: W14TextOutline | undefined;
  if (outlineEl !== undefined) {
    const wRaw = parseIntLike(attr(outlineEl, 'w', NS.w14) ?? attr(outlineEl, 'w'));
    const cap = validateLineCap(attr(outlineEl, 'cap', NS.w14) ?? attr(outlineEl, 'cap')) ?? 'flat';
    const cmpd = validateCompoundLine(attr(outlineEl, 'cmpd', NS.w14) ?? attr(outlineEl, 'cmpd')) ?? 'sng';
    const algn = validatePenAlignment(attr(outlineEl, 'algn', NS.w14) ?? attr(outlineEl, 'algn')) ?? 'ctr';
    const fill = parseFill(outlineEl, false);
    const prstDash = attr(extChild(outlineEl, NS.w14, 'prstDash'), 'val', NS.w14) ?? attr(extChild(outlineEl, NS.w14, 'prstDash'), 'val');
    const join: W14TextOutline['join'] =
      extChild(outlineEl, NS.w14, 'round') !== undefined
        ? 'round'
        : extChild(outlineEl, NS.w14, 'miter') !== undefined
          ? 'miter'
          : 'bevel';
    textOutline = {
      cap,
      cmpd,
      algn,
      join,
      ...(wRaw !== undefined && wRaw > 0 ? { w: wRaw } : {}),
      ...(fill !== undefined ? { fill } : {}),
      ...(prstDash !== undefined ? { prstDash } : {}),
    };
  }

  let scene3d: W14Scene3d | undefined;
  if (sceneEl !== undefined) {
    const camera = extChild(sceneEl, NS.w14, 'camera');
    const light = extChild(sceneEl, NS.w14, 'lightRig');
    const rot = extChild(light, NS.w14, 'rot');
    const cameraPrst = attr(camera, 'prst', NS.w14) ?? attr(camera, 'prst');
    const lightRig = attr(light, 'rig', NS.w14) ?? attr(light, 'rig');
    const lightDir = attr(light, 'dir', NS.w14) ?? attr(light, 'dir');
    scene3d = {
      ...(cameraPrst !== undefined ? { cameraPrst } : {}),
      ...(lightRig !== undefined ? { lightRig } : {}),
      ...(lightDir !== undefined ? { lightDir } : {}),
      ...(rot !== undefined ? { rotLat: coordAttr(rot, 'lat', 0), rotLon: coordAttr(rot, 'lon', 0), rotRev: coordAttr(rot, 'rev', 0) } : {}),
    };
  }

  let props3d: W14Props3d | undefined;
  if (propsEl !== undefined) {
    const bevelT = parseBevel(extChild(propsEl, NS.w14, 'bevelT')) ?? { w: 0, h: 0, prst: 'circle' };
    const bevelB = parseBevel(extChild(propsEl, NS.w14, 'bevelB')) ?? { w: 0, h: 0, prst: 'circle' };
    const extrusionClr = parseW14Color(extChild(propsEl, NS.w14, 'extrusionClr')) ?? { srgb: '#000000' };
    const contourClr = parseW14Color(extChild(propsEl, NS.w14, 'contourClr')) ?? { srgb: '#000000' };
    props3d = {
      bevelT,
      bevelB,
      extrusionClr,
      contourClr,
      extrusionH: coordAttr(propsEl, 'extrusionH', 0),
      contourW: coordAttr(propsEl, 'contourW', 0),
      prstMaterial: attr(propsEl, 'prstMaterial', NS.w14) ?? attr(propsEl, 'prstMaterial') ?? 'warmMatte',
    };
  }

  return {
    ...(glow !== undefined ? { glow } : {}),
    ...(shadow !== undefined ? { shadow } : {}),
    ...(reflection !== undefined ? { reflection } : {}),
    ...(textFill !== undefined ? { textFill } : {}),
    ...(textOutline !== undefined ? { textOutline } : {}),
    ...(scene3d !== undefined ? { scene3d } : {}),
    ...(props3d !== undefined ? { props3d } : {}),
  };
}

function cssColorOf(color: W14Color | undefined, fallback = '#000000'): string {
  return color?.srgb ?? fallback;
}

function dropShadowCss(dxPt: number, dyPt: number, blurPt: number, color: string): string {
  const r = (n: number): string => (Math.round(n * 1000) / 1000).toString();
  return `drop-shadow(${r(dxPt)}pt ${r(dyPt)}pt ${r(blurPt)}pt ${color})`;
}

/** Maps parsed w14 text effects onto IR `RunStyle` fields without replacing unrelated formatting. */
export function applyW14TextEffectsToStyle(style: RunStyle, effects: W14TextEffects | undefined): RunStyle {
  if (effects === undefined) return style;
  const out: { -readonly [K in keyof RunStyle]: RunStyle[K] } = { ...style };

  if (effects.textFill?.kind === 'solid' && effects.textFill.color?.srgb !== undefined) {
    out.color = effects.textFill.color.srgb;
  } else if (effects.textFill?.kind === 'grad' && effects.textFill.stops !== undefined && effects.textFill.stops.length > 0) {
    const angle = dmlAngleToDeg(effects.textFill.linAngle ?? 0);
    const stops = effects.textFill.stops
      .map((s) => `${cssColorOf(s.color)} ${Math.round(s.pos * 10000) / 100}%`)
      .join(', ');
    out.textFillGradient = `linear-gradient(${angle}deg, ${stops})`;
  }

  if (effects.textOutline !== undefined) {
    if (effects.textOutline.w !== undefined && effects.textOutline.w > 0) {
      out.textOutlineWidthPt = emuToPt(effects.textOutline.w);
    }
    const outlineColor = effects.textOutline.fill?.color?.srgb;
    if (outlineColor !== undefined) out.textOutlineColor = outlineColor;
    if (out.textEffect === undefined || out.textEffect === 'shadow') out.textEffect = 'outline';
  }

  const shadows: string[] = [];
  if (effects.glow !== undefined && effects.glow.rad > 0) {
    shadows.push(dropShadowCss(0, 0, emuToPt(effects.glow.rad), cssColorOf(effects.glow.color)));
  }
  if (effects.shadow !== undefined) {
    const distPt = emuToPt(effects.shadow.dist);
    const deg = dmlAngleToDeg(effects.shadow.dir);
    const rad = (deg * Math.PI) / 180;
    const flipX = effects.shadow.sx < 0 ? -1 : 1;
    const flipY = effects.shadow.sy < 0 ? -1 : 1;
    const dx = distPt * Math.cos(rad) * flipX;
    const dy = distPt * Math.sin(rad) * flipY;
    shadows.push(dropShadowCss(dx, dy, emuToPt(effects.shadow.blurRad), cssColorOf(effects.shadow.color)));
    if (out.textEffect === undefined) out.textEffect = 'shadow';
  }
  if (shadows.length > 0) {
    out.textShadowCss = [...shadows, ...(out.textShadowCss !== undefined ? [out.textShadowCss] : [])].join(' ');
  }

  Object.defineProperty(out, 'w14Effects', { value: effects, enumerable: false, configurable: true });
  return out;
}

// ---------------------------------------------------------------------------
// w16 extLst / comments
// ---------------------------------------------------------------------------

export interface OpaqueExtNode {
  readonly localName: string;
  readonly ns: string | null;
  readonly attrs: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly children: readonly OpaqueExtNode[];
}

export interface CommentReaction {
  readonly type?: string;
  readonly userId?: string;
}

export interface W16Extension {
  readonly uri: string;
  readonly payload: readonly OpaqueExtNode[];
  readonly reactions?: readonly CommentReaction[];
}

export interface W16ExtLst {
  readonly extensions: readonly W16Extension[];
}

function opaqueNode(el: XmlElement): OpaqueExtNode {
  const attrs: Record<string, string> = {};
  for (const a of el.attrs) {
    if (a.ns === NS.xmlns || a.prefix === 'xmlns') continue;
    attrs[a.qname || a.localName] = a.value;
  }
  const children: OpaqueExtNode[] = [];
  let text = '';
  for (const child of el.children) {
    if (child.type === 'text') text += child.text;
    else children.push(opaqueNode(child));
  }
  const trimmed = text.trim();
  return {
    localName: el.localName,
    ns: el.ns,
    attrs,
    children,
    ...(trimmed !== '' ? { text: trimmed } : {}),
  };
}

function urisEqual(a: string, b: string): boolean {
  return a.replace(/[{}]/g, '').toUpperCase() === b.replace(/[{}]/g, '').toUpperCase();
}

function decodeReactions(ext: XmlElement): CommentReaction[] {
  const out: CommentReaction[] = [];
  const visit = (el: XmlElement): void => {
    if (el.localName === 'reaction' || el.localName === 'react') {
      const type = attr(el, 'type') ?? attr(el, 'reactionType');
      const userId = attr(el, 'userId') ?? attr(el, 'user');
      out.push({
        ...(type !== undefined && type !== '' ? { type } : {}),
        ...(userId !== undefined && userId !== '' ? { userId } : {}),
      });
    }
    for (const child of el.children) if (child.type === 'element') visit(child);
  };
  visit(ext);
  return out;
}

function parseExtElement(ext: XmlElement): W16Extension {
  const uri = attr(ext, 'uri', NS.w16) ?? attr(ext, 'uri') ?? '';
  const payload = childElements(ext).map(opaqueNode);
  const reactions = urisEqual(uri, W16_REACTIONS_URI) ? decodeReactions(ext) : undefined;
  return {
    uri,
    payload,
    ...(reactions !== undefined && reactions.length > 0 ? { reactions } : {}),
  };
}

/** Parses `w16:extLst` / `w16:ext[@uri]`, keeping unknown payloads and decoding the reactions URI. */
export function parseW16ExtLst(el: XmlElement | undefined): W16ExtLst | undefined {
  if (el === undefined) return undefined;
  const list = el.localName === 'extLst' ? el : extChild(el, NS.w16, 'extLst');
  if (list === undefined) {
    if (el.localName === 'ext') return { extensions: [parseExtElement(el)] };
    return undefined;
  }
  const extensions = extChildren(list, NS.w16, 'ext').map(parseExtElement);
  return { extensions };
}

export interface CommentEntityInfo {
  readonly entityType: number;
  readonly extLst?: W16ExtLst;
}

/** Parses `w16cei:commentEntityInfo`; `entityType` defaults to `0`. */
export function parseCommentEntityInfo(el: XmlElement | undefined): CommentEntityInfo | undefined {
  if (el === undefined) return undefined;
  const info =
    el.localName === 'commentEntityInfo' ? el : extChild(el, NS.w16cei, 'commentEntityInfo') ?? firstChild(el, undefined, 'commentEntityInfo');
  if (info === undefined) return undefined;
  const raw = attr(info, 'entityType', NS.w16cei) ?? attr(info, 'entityType');
  const entityType = parseUnsigned(raw) ?? 0;
  const extLst = parseW16ExtLst(info);
  return {
    entityType,
    ...(extLst !== undefined ? { extLst } : {}),
  };
}

export interface AnchorIdAndNoSpellErr {
  readonly anchorId?: string;
  readonly noSpellErr: boolean;
}

/** Parses `w14:anchorId` (range `(0, 0x80000000)`) and `w14:noSpellErr` (default false). */
export function parseAnchorIdAndNoSpellErr(el: XmlElement | undefined): AnchorIdAndNoSpellErr {
  if (el === undefined) return { noSpellErr: false };
  const anchorRaw = attr(el, 'anchorId', NS.w14) ?? attr(el, 'anchorId');
  const n = parseLongHexNumber(anchorRaw);
  const anchorId = n !== undefined && isValidW14LongHexRange(n) ? formatLongHex8(n) : undefined;
  const noSpell = onOff(attr(el, 'noSpellErr', NS.w14) ?? attr(el, 'noSpellErr'), false);
  return {
    noSpellErr: noSpell === true,
    ...(anchorId !== undefined ? { anchorId } : {}),
  };
}

export interface CommentExtensible {
  readonly durableId: string;
  readonly dateUtc?: string;
  readonly intelligentPlaceholder?: boolean;
  readonly extLst?: W16ExtLst;
  readonly reactions?: readonly CommentReaction[];
  readonly entityInfo?: CommentEntityInfo;
}

function parseCommentExtensible(el: XmlElement): CommentExtensible | undefined {
  const durableRaw = attr(el, 'durableId', NS.w16cex) ?? attr(el, 'durableId');
  if (durableRaw === undefined) return undefined;
  const n = parseLongHexNumber(durableRaw);
  if (n === undefined || !isValidW14LongHexRange(n)) return undefined;
  const durableId = formatLongHex8(n);
  if (!isValidW14ParaId(durableId)) return undefined;
  const dateUtc = attr(el, 'dateUtc', NS.w16cex) ?? attr(el, 'dateUtc');
  const intelligentPlaceholder = onOff(attr(el, 'intelligentPlaceholder', NS.w16cex) ?? attr(el, 'intelligentPlaceholder'));
  const extLst = parseW16ExtLst(el);
  const reactions = extLst?.extensions.flatMap((e) => e.reactions ?? []) ?? [];
  const entityInfo = parseCommentEntityInfo(el);
  return {
    durableId,
    ...(dateUtc !== undefined && dateUtc !== '' ? { dateUtc } : {}),
    ...(intelligentPlaceholder !== undefined ? { intelligentPlaceholder } : {}),
    ...(extLst !== undefined ? { extLst } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
    ...(entityInfo !== undefined ? { entityInfo } : {}),
  };
}

export interface CommentsExtensiblePart {
  readonly comments: readonly CommentExtensible[];
  readonly extLst?: W16ExtLst;
}

/** Parses `w16cex:commentsExtensible`. */
export function parseCommentsExtensibleRoot(root: XmlElement): CommentsExtensiblePart {
  const comments: CommentExtensible[] = [];
  for (const child of extChildren(root, NS.w16cex, 'commentExtensible')) {
    const parsed = parseCommentExtensible(child);
    if (parsed !== undefined) comments.push(parsed);
  }
  const extLst = parseW16ExtLst(root);
  return {
    comments,
    ...(extLst !== undefined ? { extLst } : {}),
  };
}

/** `w16se:symEx/@char` as a Unicode string (`String.fromCodePoint` covers the full range). */
export function decodeSymExChar(char: string | undefined): string {
  const n = parseLongHexNumber(char);
  if (n === undefined || n <= 0 || n > 0x10ffff) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}
