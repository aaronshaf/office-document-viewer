import { NS } from '../../xml/namespaces.js';
import { getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';

export function twipsToPt(twips: number): number {
  return twips / 20;
}

export function halfPointsToPt(halfPoints: number): number {
  return halfPoints / 2;
}

export function eighthsOfPointToPt(eighths: number): number {
  return eighths / 8;
}

/** Clamps an OOXML border width in eighths of a point (ECMA-376 §17.3.4): 0 stays 0; positive values clamp to 2..96 (0.25pt..12pt). */
export function clampBorderEighths(eighths: number): number {
  if (eighths <= 0) return 0;
  return Math.max(2, Math.min(96, eighths));
}

export function emuToPt(emu: number): number {
  return emu / 12700;
}

/** Parses an integer attribute (default namespace: WordprocessingML). Returns `undefined` if absent or non-numeric. */
export function parseIntAttr(el: XmlElement | undefined, localName: string, ns: string | null = NS.w): number | undefined {
  const raw = getAttr(el, ns, localName) ?? (ns === null ? undefined : getAttr(el, null, localName));
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

export type ToggleValue = 'on' | 'off' | 'inherit';

/**
 * Parses an OOXML `ST_OnOff` lexical token (ECMA-376 §22.9.2.13).
 * Accepts `'1' | 'true' | 'on'` → `true`, `'0' | 'false' | 'off'` → `false`,
 * and returns `null` for any other token.
 */
export function parseOnOffToken(raw: string): boolean | null {
  switch (raw.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'on':
      return true;
    case '0':
    case 'false':
    case 'off':
      return false;
    default:
      return null;
  }
}

/**
 * Interprets an OOXML on/off element (`<w:b/>`, `<w:b w:val="0"/>`).
 * `undefined` element -> `'inherit'`; bare element -> `'on'`;
 * unrecognized lexical token -> `'inherit'`.
 */
export function parseToggleAttr(el: XmlElement | undefined): ToggleValue {
  if (el === undefined) return 'inherit';
  const raw = getAttrLocal(el, 'val');
  if (raw === undefined) return 'on';
  const parsed = parseOnOffToken(raw);
  if (parsed === null) return 'inherit';
  return parsed ? 'on' : 'off';
}

const INTEGER_RE = /^[+-]?\d+$/;
const DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** DrawingML `ST_Angle` (60000ths of a degree) to degrees. Clockwise-positive from +X (ECMA-376 §20.1.10.3). */
export function dmlAngleToDeg(val: number): number {
  return val / 60000;
}

/**
 * DrawingML `ST_FixedPercentage` / `ST_PositiveFixedPercentage` to a ratio (`1` = 100%).
 * Accepts the integer form (`100000` = 100%) or the transitional decimal form with a trailing `%` (`50%` = 0.5).
 */
export function dmlFixedPercentToRatio(val: string | number): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val / 100000 : undefined;
  const t = val.trim();
  if (t.endsWith('%')) {
    const body = t.slice(0, -1);
    return DECIMAL_RE.test(body) ? Number(body) / 100 : undefined;
  }
  return INTEGER_RE.test(t) ? Number(t) / 100000 : undefined;
}

/** DrawingML text size and spacing in hundredths of a point (`a:rPr/@sz`, `a:spcPts/@val`) to points. */
export function hundredthPtToPt(val: number): number {
  return val / 100;
}

/** A resolved `w:tblW` / `w:tcW` width (ECMA-376 §17.4.88 CT_TblWidth). */
export type WmlTblWidth =
  | { readonly kind: 'dxa'; readonly twips: number }
  | { readonly kind: 'pct'; readonly percent: number }
  | { readonly kind: 'auto' }
  | { readonly kind: 'nil' };

/**
 * Interprets a table or cell width. `dxa` is in twips; `pct` is in fiftieths of a percent (`5000` = 100%), or a
 * transitional `NN%` string. `auto` and `nil` ignore the numeric value. An absent or unknown `type` yields `undefined`.
 */
export function parseWmlTblWidth(w: string | undefined, type: string | undefined): WmlTblWidth | undefined {
  switch (type?.trim()) {
    case 'auto':
      return { kind: 'auto' };
    case 'nil':
      return { kind: 'nil' };
    case 'dxa': {
      const t = w?.trim();
      if (t === undefined || !DECIMAL_RE.test(t)) return undefined;
      return { kind: 'dxa', twips: Number(t) };
    }
    case 'pct': {
      const t = w?.trim();
      if (t === undefined || t === '') return undefined;
      if (t.endsWith('%')) {
        const body = t.slice(0, -1);
        return DECIMAL_RE.test(body) ? { kind: 'pct', percent: Number(body) } : undefined;
      }
      return INTEGER_RE.test(t) ? { kind: 'pct', percent: Number(t) / 50 } : undefined;
    }
    default:
      return undefined;
  }
}

/** Points per unit for the ST_UniversalMeasure suffixes (`pc` and `pi` are both picas, 12 pt). */
const UNIVERSAL_PT: Readonly<Record<string, number>> = {
  pt: 1,
  pc: 12,
  pi: 12,
  in: 72,
  cm: 72 / 2.54,
  mm: 72 / 25.4,
};

const SIGNED_UNIVERSAL_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*(mm|cm|in|pt|pc|pi)?\s*$/i;

/**
 * Parses a signed `ST_SignedTwipsMeasure` into points. A bare integer is twips (20 per point); a decimal value must
 * carry an `ST_UniversalMeasure` suffix (`pt`, `in`, `cm`, `mm`, `pc`, `pi`). Negative values are allowed.
 */
export function parseSignedTwipPt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = SIGNED_UNIVERSAL_RE.exec(raw);
  if (m === null) return undefined;
  const numText = m[1] as string;
  const n = Number(numText);
  if (!Number.isFinite(n)) return undefined;
  const unit = m[2]?.toLowerCase();
  if (unit === undefined) return INTEGER_RE.test(numText) ? n / 20 : undefined;
  return n * (UNIVERSAL_PT[unit] as number);
}
