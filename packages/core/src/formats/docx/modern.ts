/**
 * Modern WordprocessingML (MS-DOCX & ECMA-376) helpers for paragraph IDs (`w14:paraId`),
 * customXml `w:dataBinding/@w:storeItemID` GUID normalization, and tracked formatting precedence
 * (`w:rPrChange` / `w:pPrChange` / `w:sectPrChange`).
 */

const HEX8_RE = /^[0-9a-fA-F]{8}$/;

/**
 * MS-DOCX §2.5.1.1 / §2.8.3.1: `w14:paraId` (and `w16cid:durableId`) must be an 8-digit hex
 * unsigned 32-bit value strictly greater than `0x00000000` and strictly less than `0x80000000`
 * (non-zero with the high bit clear).
 */
export function isValidW14ParaId(hex8: string): boolean {
  if (!HEX8_RE.test(hex8)) return false;
  const val = Number.parseInt(hex8, 16) >>> 0;
  return val > 0 && val < 0x8000_0000;
}

/**
 * ECMA-376 Part 1 §17.5.2.7 (`w:dataBinding/@w:storeItemID`) & Part 2 §10.3:
 * Normalize optional surrounding `{...}` braces and compare GUIDs case-insensitively.
 */
export function normalizeStoreItemGuid(guid: string): string {
  const trimmed = guid.trim();
  const unwrapped =
    trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1).trim() : trimmed;
  return unwrapped.toLowerCase();
}

export function storeItemGuidsMatch(guidA: string, guidB: string): boolean {
  const a = normalizeStoreItemGuid(guidA);
  const b = normalizeStoreItemGuid(guidB);
  return a.length > 0 && a === b;
}

/**
 * ECMA-376 Part 1 §17.13.5 (`w:rPrChange`, `w:pPrChange`, `w:sectPrChange`):
 * Outer properties hold the accepted (final) state; nested `*Change` children hold the
 * prior formatting snapshot used when rendering original/diff views.
 */
export function resolveTrackedFormatValue<T>(
  parentVal: T,
  changeVal: T | undefined,
  showOriginal: boolean,
): T {
  return showOriginal && changeVal !== undefined ? changeVal : parentVal;
}
