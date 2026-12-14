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
