/**
 * Pure ISO 32000-1 / 32000-2 helpers. Each function mirrors one formally stated fact (xref resolution, page boxes,
 * CTM, blend modes, security handler, interactive features, optional content, signatures, text-string encodings).
 * No I/O, no state, no dependencies.
 */
import type { PdfRect } from '../../ir/types.js';

// ---------------------------------------------------------------- §7.5 file structure

/** Validates a PDF `(major, minor)` version: `1.0`..`1.7` or `2.0`. */
export function isValidPdfVersion(major: number, minor: number): boolean {
  return Number.isInteger(major) && Number.isInteger(minor) && ((major === 1 && minor >= 0 && minor <= 7) || (major === 2 && minor === 0));
}

/** Parses `"1.7"` style version text and validates it. */
export function isValidPdfVersionString(version: string): boolean {
  const m = /^(\d+)\.(\d+)$/.exec(version);
  return m !== null && isValidPdfVersion(Number(m[1]), Number(m[2]));
}

/** One cross-reference revision: `(objectNumber, byteOffset)` pairs. */
export type XrefRevision = ReadonlyArray<readonly [number, number]>;

/** Looks up an object's offset in a single revision table (first match wins). */
export function lookupXrefRevision(rev: XrefRevision, objNum: number): number | undefined {
  for (const [n, off] of rev) if (n === objNum) return off;
  return undefined;
}

/** Resolves an offset across chronological revisions; later revisions override earlier ones. */
export function resolveXrefOffset(revisions: readonly XrefRevision[], objNum: number): number | undefined {
  let acc: number | undefined;
  for (const rev of revisions) acc = lookupXrefRevision(rev, objNum) ?? acc;
  return acc;
}

/** Cross-reference entry status `"f"` marks a free (unallocated) object. */
export function isFreeXrefEntry(status: string): boolean {
  return status === 'f';
}

/** Annex F: `/Linearized /L` must equal the actual file length. */
export function isValidLinearizedLen(declaredLen: number, actualLen: number): boolean {
  return declaredLen > 0 && declaredLen === actualLen;
}

// ---------------------------------------------------------------- §7.7.3 pages & boxes

/** `CropBox ∩ MediaBox` (component-wise clamp). */
export function clampBoxToMedia(media: PdfRect, crop: PdfRect): PdfRect {
  return {
    x0: Math.max(media.x0, crop.x0),
    y0: Math.max(media.y0, crop.y0),
    x1: Math.min(media.x1, crop.x1),
    y1: Math.min(media.y1, crop.y1),
  };
}
export const clampCropBox = clampBoxToMedia;

/** Normalizes `/Rotate` into `{0, 90, 180, 270}` (floored to a multiple of 90, mod 360). */
export function normalizePdfRotate(deg: number): 0 | 90 | 180 | 270 {
  if (!Number.isFinite(deg)) return 0;
  const m = ((Math.trunc(deg) % 360) + 360) % 360;
  return (Math.floor(m / 90) * 90) as 0 | 90 | 180 | 270;
}

/** Effective page dimension in default user space points: `raw × UserUnit`. */
export function effectivePageDimPts(rawPts: number, userUnit: number): number {
  return rawPts * userUnit;
}

/** Inheritable page attribute: the page value overrides the parent `/Pages` value. */
export function inheritPageAttr<T>(page: T | undefined, parent: T | undefined): T | undefined {
  return page ?? parent;
}

// ---------------------------------------------------------------- §8.3 CTM, §7.4.4.4 predictors, §11.3.5 blend modes

/** `[a b c d e f]` affine matrix. */
export type Matrix = readonly [number, number, number, number, number, number];
export const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0];

/** Applies `[a b c d e f]` to `(x, y)`: `(a·x + c·y + e, b·x + d·y + f)`. */
export function applyCtmPoint(m: Matrix, x: number, y: number): readonly [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** `a × b` in PDF row-vector convention (apply `a` first, then `b`). */
export function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

/** PNG Paeth predictor: ties prefer `a`, then `b`, then `c`. */
export function pngPaethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const BLEND_MODES: ReadonlySet<string> = new Set([
  'Normal', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn',
  'HardLight', 'SoftLight', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity',
]);

/** One of the 16 standard blend modes (`Compatible` is a legacy alias and is rejected). */
export function isValidBlendMode(mode: string): boolean {
  return BLEND_MODES.has(mode);
}

// ---------------------------------------------------------------- §9 fonts, §7.6.3 security

/** `/ToUnicode` takes precedence over `/Encoding`. */
export function resolvePdfCharUnicode(toUnicode: string | undefined, encoding: string | undefined): string | undefined {
  return toUnicode ?? encoding;
}

/** Tests a 1-based `/P` permission bit. Works on the unsigned 32-bit view of `pMask`. */
export function pdfPermAllows(pMask: number, bitPos: number): boolean {
  if (!Number.isInteger(bitPos) || bitPos < 1 || bitPos > 32) return false;
  return (((pMask >>> 0) >>> (bitPos - 1)) & 1) === 1;
}

export type PdfCipherSelection = 'RC4' | 'AES-128-or-RC4' | 'AES-256' | 'unsupported';

/** Standard security handler cipher family from `/V` and `/R`. */
export function selectPdfCipher(v: number, r: number): PdfCipherSelection {
  if (v === 1 || v === 2) return 'RC4';
  if (v === 4) return 'AES-128-or-RC4';
  if (v === 5 && (r === 5 || r === 6)) return 'AES-256';
  return 'unsupported';
}

const FONT_SUBTYPES: ReadonlySet<string> = new Set(['Type0', 'Type1', 'MMType1', 'Type3', 'TrueType', 'CIDFontType0', 'CIDFontType2']);

export function isValidPdfFontSubtype(subtype: string): boolean {
  return FONT_SUBTYPES.has(subtype);
}

// ---------------------------------------------------------------- §12 interactive features

/** 1-indexed bit test on an annotation / field flag word. */
export function annotFlagSet(flags: number, bitPos1: number): boolean {
  return bitPos1 >= 1 && bitPos1 <= 32 && Math.floor((flags >>> 0) / 2 ** (bitPos1 - 1)) % 2 === 1;
}

/** Prints iff Print (bit 3) is set and Hidden (bit 2) is clear. */
export function annotIsPrintable(flags: number): boolean {
  return annotFlagSet(flags, 3) && !annotFlagSet(flags, 2);
}

/** Suppressed on screen when Hidden (bit 2) or NoView (bit 6) is set. */
export function annotIsHiddenOrNoView(flags: number): boolean {
  return annotFlagSet(flags, 2) || annotFlagSet(flags, 6);
}

/** Field `/Ff` bit 1 = ReadOnly. */
export function fieldIsReadOnly(ff: number): boolean {
  return annotFlagSet(ff, 1);
}

const UNSAFE_ACTIONS: ReadonlySet<string> = new Set(['Launch', 'JavaScript', 'SubmitForm', 'ImportData', 'GoToR', 'URI']);

/**
 * Action classifier for a read-only viewer. `URI` actions are classified unsafe here (they navigate away); the parser
 * still keeps `http(s)`/`mailto`/`tel` URIs through `sanitizeHref`. A `URI` whose target uses the `javascript:` scheme
 * is always unsafe.
 */
export function isUnsafePdfAction(actionType: string): boolean {
  return UNSAFE_ACTIONS.has(actionType);
}

/** Actions that must never be surfaced, even as a sanitized link: scripting, launching, form submission/import. */
export function isActiveContentAction(actionType: string, uri?: string): boolean {
  if (actionType === 'JavaScript' || actionType === 'Launch' || actionType === 'SubmitForm' || actionType === 'ImportData') return true;
  if (actionType === 'URI' && uri !== undefined) return /^\s*javascript\s*:/i.test(uri.replace(/[\u0000- ]/g, ''));
  return false;
}

const TRANSITIONS: ReadonlySet<string> = new Set([
  'Split', 'Blinds', 'Box', 'Wipe', 'Dissolve', 'Glitter', 'R', 'Fly', 'Push', 'Cover', 'Uncover', 'Fade',
]);

export function isValidPageTransition(style: string): boolean {
  return TRANSITIONS.has(style);
}

/** Rectilinear `/Measure` scaling: `⌊pts × num / den⌋`; `0` for a zero denominator. */
export function measureScaleUnits(pts: number, scaleNum: number, scaleDen: number): number {
  return scaleDen === 0 ? 0 : Math.floor((pts * scaleNum) / scaleDen);
}

// ---------------------------------------------------------------- §8.4 / §8.5 paths

export function isValidLineCap(lc: number): boolean {
  return Number.isInteger(lc) && lc >= 0 && lc <= 2;
}

export function isValidLineJoin(lj: number): boolean {
  return Number.isInteger(lj) && lj >= 0 && lj <= 2;
}

/** Fill-rule membership of a point with the given winding/crossing count. */
export function fillRuleIncludes(evenOdd: boolean, crossings: number): boolean {
  return evenOdd ? Math.abs(crossings) % 2 === 1 : crossings !== 0;
}

/** Decoded byte length of a hex string with `hexDigits` digits (odd trailing digit padded with `0`). */
export function hexStringByteLen(hexDigits: number): number {
  return Math.floor((hexDigits + 1) / 2);
}

/** `/SMask` channel selection (`/Alpha` vs `/Luminosity`). */
export function softMaskEffectiveAlpha(isLuminosity: boolean, alphaVal: number, lumVal: number): number {
  return isLuminosity ? lumVal : alphaVal;
}

/** A miter join falls back to a bevel when the miter ratio exceeds the miter limit. */
export function miterFallbackToBevel(miterRatio: number, miterLimit: number): boolean {
  return miterRatio > miterLimit;
}

export function lineCapName(code: number): 'butt' | 'round' | 'square' {
  return code === 1 ? 'round' : code === 2 ? 'square' : 'butt';
}

export function lineJoinName(code: number): 'miter' | 'round' | 'bevel' {
  return code === 1 ? 'round' : code === 2 ? 'bevel' : 'miter';
}

// ---------------------------------------------------------------- §8.11 / §8.7 / §7.10 / §12.8 / §7.9.2

export type OcmdPolicy = 'AllOn' | 'AnyOn' | 'AnyOff' | 'AllOff';

/** Optional content membership policy over the visibility states of the member groups (default `AnyOn`). */
export function evalOcmdPolicy(policy: string, states: readonly boolean[]): boolean {
  switch (policy) {
    case 'AllOn':
      return states.every((s) => s);
    case 'AnyOn':
      return states.some((s) => s);
    case 'AnyOff':
      return states.some((s) => !s);
    case 'AllOff':
      return states.every((s) => !s);
    default:
      return states.some((s) => s);
  }
}

export function isValidPdfShadingType(t: number): boolean {
  return Number.isInteger(t) && t >= 1 && t <= 7;
}

export function isValidPdfFunctionType(t: number): boolean {
  return t === 0 || t === 2 || t === 3 || t === 4;
}

/** `/ByteRange [off1 len1 off2 len2]`: starts at 0, non-overlapping gap, ends within the file. */
export function isValidByteRange(off1: number, len1: number, off2: number, len2: number, fileLen: number): boolean {
  return off1 === 0 && off1 + len1 < off2 && off2 + len2 <= fileLen;
}

/** Whether DocMDP transform level `p` (1..3) permits a post-signature `action`. */
export function docMdpAllows(p: number, action: string): boolean {
  if (p === 2) return action === 'fillForm' || action === 'sign';
  if (p === 3) return action === 'fillForm' || action === 'sign' || action === 'annotate';
  return false;
}

export type PdfTextEncoding = 'UTF-16BE' | 'UTF-8' | 'PDFDocEncoding';

/** Detects a PDF text-string encoding from its first three bytes (BOM). */
export function detectPdfTextEncoding(b0: number, b1: number, b2: number): PdfTextEncoding {
  if (b0 === 0xfe && b1 === 0xff) return 'UTF-16BE';
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) return 'UTF-8';
  return 'PDFDocEncoding';
}

export type PdfTjRegime = 'kerning' | 'tracking' | 'wordSpace' | 'tabularJump';

/** Classifies a PDF `TJ` numeric adjustment (thousandths of em, negative = widen) relative to font space width (ISO 32000-1 §9.4.3 / `PdfDocFormatting.lean`). */
export function classifyTjAdjustment(tjAdj: number, spaceWidth: number): PdfTjRegime {
  const gap = -tjAdj;
  if (gap < 100) return 'kerning';
  if (gap * 2 < spaceWidth) return 'tracking';
  if (gap * 2 < spaceWidth * 3) return 'wordSpace';
  return 'tabularJump';
}

// ---------------------------------------------------------------- archival profiles, subset fonts, form appearance

const PDFA1_FORBIDDEN_FILTERS: ReadonlySet<string> = new Set(['LZWDecode', 'JBIG2Decode', 'JPXDecode']);

/** Archival profile level 1: no encryption, no transparency, and none of the LZW / JBIG2 / JPX stream filters. */
export function isPdfA1Permitted(hasEncrypt: boolean, hasTransparency: boolean, filterName: string): boolean {
  return !hasEncrypt && !hasTransparency && !PDFA1_FORBIDDEN_FILTERS.has(filterName);
}

/** Print-exchange profile: a page must not declare both `/TrimBox` and `/ArtBox`. */
export function hasPdfXBoxConflict(hasTrimBox: boolean, hasArtBox: boolean): boolean {
  return hasTrimBox && hasArtBox;
}

/** §9.6.4 subset tag: exactly six ASCII uppercase letters, `+`, then a non-empty font name. */
export function isValidSubsetPrefix(baseFont: string): boolean {
  return /^[A-Z]{6}\+.+$/s.test(baseFont);
}

export type PdfFormQuadding = 'left' | 'center' | 'right';

/** §12.7.3.3 `/Q`: 1 = centered, 2 = right-justified, anything else (including absent) = left. */
export function resolveFormQuadding(q: number | undefined): PdfFormQuadding {
  return q === 1 ? 'center' : q === 2 ? 'right' : 'left';
}

/** §12.7.4.3 comb cell width in pt: `rectWidth / maxLen`; `undefined` when either input is not positive. */
export function computeCombCellPt(rectWidthPt: number, maxLen: number): number | undefined {
  return rectWidthPt > 0 && maxLen > 0 ? rectWidthPt / maxLen : undefined;
}

/** §12.7.3.3: a `0 Tf` in `/DA` requests automatic font sizing. */
export function isAutoFontSizeDa(tfSizePt: number): boolean {
  return tfSizePt === 0;
}

function isPdfWhitespaceByte(c: number): boolean {
  return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
}

function isPdfDelimiterByte(c: number): boolean {
  return c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}

/**
 * §8.9.7 inline image `EI` terminator: preceded by whitespace and followed by whitespace, a delimiter, or the end of
 * the data (`nextByte` undefined). A missing `prevByte` (start of data) is never a valid terminator.
 */
export function isDelimitedInlineImageEi(prevByte: number | undefined, nextByte: number | undefined): boolean {
  if (prevByte === undefined || !isPdfWhitespaceByte(prevByte)) return false;
  return nextByte === undefined || isPdfWhitespaceByte(nextByte) || isPdfDelimiterByte(nextByte);
}

/** Form field flag bits (`/Ff`, 1-indexed). */
export const FIELD_FLAG_MULTILINE = 13;
export const FIELD_FLAG_PASSWORD = 14;
export const FIELD_FLAG_FILE_SELECT = 21;
export const FIELD_FLAG_COMB = 25;

/** Comb layout applies only to text fields with Comb set, a positive `/MaxLen`, and Multiline / Password / FileSelect clear. */
export function isCombField(ff: number, maxLen: number | undefined): boolean {
  return (
    maxLen !== undefined && maxLen > 0 &&
    annotFlagSet(ff, FIELD_FLAG_COMB) &&
    !annotFlagSet(ff, FIELD_FLAG_MULTILINE) &&
    !annotFlagSet(ff, FIELD_FLAG_PASSWORD) &&
    !annotFlagSet(ff, FIELD_FLAG_FILE_SELECT)
  );
}

// ---------------------------------------------------------------- ISO 32000 viewer edge cases (facts #52)

/** ISO 32000-1 §7.4.4.4 Flate/LZW predictor row byte width: `ceil(columns * colors * bpc / 8)`. */
export function predictorRowBytes(columns: number, colors: number, bpc: number): number {
  if (columns <= 0 || colors <= 0 || bpc <= 0) return 0;
  return Math.floor((columns * colors * bpc + 7) / 8);
}

/** ISO 32000-1 §7.4.4.4 Flate/LZW predictor pixel byte width: `ceil(colors * bpc / 8)`. */
export function predictorPixelBytes(colors: number, bpc: number): number {
  if (colors <= 0 || bpc <= 0) return 0;
  return Math.floor((colors * bpc + 7) / 8);
}

/** ISO 32000-1 §7.4.4.4 valid `/Predictor` values: 1 (none), 2 (TIFF), or 10..15 (PNG). */
export function isValidPdfPredictor(predictor: number): boolean {
  return Number.isInteger(predictor) && (predictor === 1 || predictor === 2 || (predictor >= 10 && predictor <= 15));
}

/** ISO 32000-1 §11.6.5.2 `/SMask /Luminosity` Rec.601 luma in milli-units (`0..1000`). */
export function luminosityMilli(rMilli: number, gMilli: number, bMilli: number): number {
  return Math.floor((300 * rMilli + 590 * gMilli + 110 * bMilli) / 1000);
}

/** ISO 32000-1 §7.6.1 objects exempt from encryption: `/Encrypt`, `/XRef` streams, and unencrypted `/Metadata`. */
export function shouldEncryptPdfObject(
  objNum: number,
  encryptObjNum: number,
  isXrefStream: boolean,
  isUnencryptedMeta: boolean,
): boolean {
  return objNum !== encryptObjNum && !isXrefStream && !isUnencryptedMeta;
}

/** ISO 32000-1 §7.11.3 File Specification filename key precedence: `UF > F > Unix > DOS > Mac`. */
export function fileSpecKeyPriority(
  hasUf: boolean,
  hasF: boolean,
  hasUnix: boolean,
  hasDos: boolean,
  hasMac: boolean,
): 'UF' | 'F' | 'Unix' | 'DOS' | 'Mac' | 'none' {
  if (hasUf) return 'UF';
  if (hasF) return 'F';
  if (hasUnix) return 'Unix';
  if (hasDos) return 'DOS';
  if (hasMac) return 'Mac';
  return 'none';
}

/** ISO 32000-1 §7.5.4 maximum valid cross-reference generation number is 65535. */
export function isValidXrefGen(gen: number): boolean {
  return Number.isInteger(gen) && gen >= 0 && gen <= 65535;
}

/** ISO 32000-1 §8.4.3.2 hairline `0 w` clamps to 1 device pixel (`minDevicePixelMilliPt`). */
export function clampHairlineWidthMilliPt(lineWidthMilliPt: number, minDevicePixelMilliPt: number): number {
  return lineWidthMilliPt === 0 ? minDevicePixelMilliPt : lineWidthMilliPt;
}

/** ISO 32000-1 §8.9.6.4 colour-key `/Mask` tests a raw integer sample against `[minVal, maxVal]` (inclusive). */
export function isColorKeyMasked(sample: number, minVal: number, maxVal: number): boolean {
  return minVal <= sample && sample <= maxVal;
}

/** ISO 32000-1 §11.6.5.3 `/Matte` un-preblending in milli-units: `c = m + (c' - m) / alpha` (alpha > 0). */
export function unmatteChannelMilli(preblendedMilli: number, matteMilli: number, alphaMilli: number): number {
  if (alphaMilli <= 0) return matteMilli;
  // Floor division on integers (matches the Lean `Int` reference for negative numerators).
  return matteMilli + Math.floor(((preblendedMilli - matteMilli) * 1000) / alphaMilli);
}

/** ISO 32000-1 §7.10.4 Type 3 Stitching Function: index of the sub-function selected over sorted `/Bounds`. */
export function selectStitchingSubfunction(x: number, bounds: readonly number[]): number {
  let index = 0;
  for (const b of bounds) {
    if (x < b) return index;
    index++;
  }
  return index;
}

/** ISO 32000-1 §7.10.2 valid Type 0 Function `/BitsPerSample` values. */
export function isValidBitsPerSample(bps: number): boolean {
  return bps === 1 || bps === 2 || bps === 4 || bps === 8 || bps === 12 || bps === 16 || bps === 24 || bps === 32;
}

/** ISO 32000-1 §8.7.4.3 shading `/Background` applies only to `/PatternType 2` paints, never the `sh` operator. */
export function shadingUsesBackground(isPatternPaint: boolean): boolean {
  return isPatternPaint;
}

/**
 * ISO 32000-1 §8.11.4.4 OCG visibility combining user override, base state, and `/Usage`
 * (`/PrintState` when printing, `/ViewState` when displaying).
 */
export function effectiveOcgVisible(
  userSet: boolean,
  baseVisible: boolean,
  isPrint: boolean,
  printState: boolean | undefined,
  viewState: boolean | undefined,
): boolean {
  if (userSet) return baseVisible;
  if (!baseVisible) return false;
  const usage = isPrint ? printState : viewState;
  return usage === undefined ? true : usage;
}

/** ISO 32000-1 §8.9.5 Table 89 `/SMaskInData` mode for `/JPXDecode`. */
export function jpxSmaskMode(smaskInData: number): 'unpremultiplied' | 'premultiplied' | 'ignore' {
  if (smaskInData === 1) return 'unpremultiplied';
  if (smaskInData === 2) return 'premultiplied';
  return 'ignore';
}
