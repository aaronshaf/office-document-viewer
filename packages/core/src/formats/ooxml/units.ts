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
 * Interprets an OOXML on/off element (`<w:b/>`, `<w:b w:val="0"/>`).
 * `undefined` element -> `'inherit'`; bare element -> `'on'`.
 */
export function parseToggleAttr(el: XmlElement | undefined): ToggleValue {
  if (el === undefined) return 'inherit';
  const raw = getAttrLocal(el, 'val');
  if (raw === undefined) return 'on';
  switch (raw.trim().toLowerCase()) {
    case '0':
    case 'false':
    case 'off':
      return 'off';
    default:
      return 'on';
  }
}
