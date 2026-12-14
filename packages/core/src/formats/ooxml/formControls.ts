/**
 * Pure ECMA-376 / ODF 1.3 form-control and PresentationML text-layout resolution rules.
 *
 * Used by the DOCX, ODT, PPTX, and ODP parsers and verified directly against the
 * `form-controls` (Round 24) and `presentation-text-layout` (Round 22) Lean conformance vectors.
 */

export type OdfCheckboxState = 'checked' | 'unchecked' | 'unknown';

export interface SdtLockPermissions {
  readonly editable: boolean;
  readonly deletable: boolean;
}

/**
 * ECMA-376 Part 1 §17.16.8 (`w:checkBox`): explicit `w:checked` overrides `w:default`;
 * omitted `w:checked` falls back to `w:default` (false when both omitted).
 */
export function resolveFormCheckbox(
  checkedAttr: boolean | null | undefined,
  defaultAttr: boolean | null | undefined,
): boolean {
  if (checkedAttr !== null && checkedAttr !== undefined) return checkedAttr;
  return defaultAttr === true;
}

/**
 * ODF 1.3 Part 3 §13.5.7 (`form:checkbox`): `form:current-state` overrides `form:state`.
 * When `form:is-tristate` is false, `'unknown'` collapses to `'unchecked'`.
 */
export function resolveOdfCheckboxState(
  tristate: boolean,
  currentState: OdfCheckboxState | null | undefined,
  defaultState: OdfCheckboxState | null | undefined,
): OdfCheckboxState {
  const raw: OdfCheckboxState = currentState ?? defaultState ?? 'unchecked';
  if (!tristate && raw === 'unknown') return 'unchecked';
  return raw;
}

/**
 * ECMA-376 Part 1 §17.16.12 (`w:ddList`): `w:result` overrides `w:default`;
 * returns `null` when the resolved 0-based index is absent or out of bounds.
 */
export function resolveFormDropdown(
  entries: readonly string[],
  resultIdx: number | null | undefined,
  defaultIdx: number | null | undefined,
): string | null {
  const idx = resultIdx !== null && resultIdx !== undefined ? resultIdx : defaultIdx;
  if (idx === null || idx === undefined || !Number.isInteger(idx) || idx < 0 || idx >= entries.length) {
    return null;
  }
  return entries[idx] ?? null;
}

/**
 * ECMA-376 Part 1 §17.5.2.23 (`ST_Lock` on `w:sdtPr/w:lock`).
 */
export function resolveSdtLock(lockMode: string | null | undefined): SdtLockPermissions {
  switch (lockMode) {
    case 'sdtLocked':
      return { editable: true, deletable: false };
    case 'contentLocked':
      return { editable: false, deletable: true };
    case 'sdtContentLocked':
      return { editable: false, deletable: false };
    default:
      return { editable: true, deletable: true };
  }
}

/**
 * ECMA-376 Part 1 §17.16.32 (`w:textInput`) / ODF `form:text`: current value overrides
 * default value, truncated to `maxLength` code points when `maxLength > 0`.
 */
export function resolveFormTextValue(
  currentValue: string | null | undefined,
  defaultValue: string | null | undefined,
  maxLength?: number | null,
): string {
  const raw = currentValue !== null && currentValue !== undefined ? currentValue : (defaultValue ?? '');
  if (maxLength !== null && maxLength !== undefined && Number.isInteger(maxLength) && maxLength > 0) {
    return [...raw].slice(0, maxLength).join('');
  }
  return raw;
}

/**
 * ECMA-376 Part 1 §19.3.1.38 (`p:sld/@show`): omitted defaults to visible (`hidden: false`).
 */
export function isSlideHidden(showAttr: boolean | string | null | undefined): boolean {
  if (showAttr === false) return true;
  if (typeof showAttr === 'string') {
    const norm = showAttr.trim().toLowerCase();
    return norm === '0' || norm === 'false' || norm === 'off';
  }
  return false;
}

/**
 * ECMA-376 Part 1 §19.3.1.24 (`p:hf` boolean flags): omitted flag defaults to enabled (`true`).
 */
export function isHeaderFooterEnabled(flag: boolean | string | null | undefined): boolean {
  if (flag === false) return false;
  if (typeof flag === 'string') {
    const norm = flag.trim().toLowerCase();
    return norm !== '0' && norm !== 'false' && norm !== 'off';
  }
  return true;
}

/**
 * ECMA-376 Part 1 §21.1.2.1.2 (`a:normAutofit/@fontScale`, in 1/1000ths of a percent):
 * minimum clamp is 1000 (1%), maximum is 100000 (100%).
 */
export function clampAutofitFontScale(rawFontScale: number): number {
  if (!Number.isFinite(rawFontScale)) return 100_000;
  return Math.min(100_000, Math.max(1_000, Math.trunc(rawFontScale)));
}

/** Scales a base hundredth-point font size by a clamped `a:normAutofit/@fontScale`. */
export function scaleAutofitHundredthPt(baseHundredthPt: number, rawFontScale: number): number {
  const scale = clampAutofitFontScale(rawFontScale);
  return Math.floor((baseHundredthPt * scale) / 100_000);
}

/** Clamps a PresentationML paragraph outline level (`a:pPr/@lvl`) to `0..8`. */
export function clampPresentationOutlineLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.min(8, Math.max(0, Math.trunc(level)));
}

/** Maps 1-based ODF `<text:list>` nesting depth to a 0-based outline level (`0..8`). */
export function odfListDepthToLevel(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 1) return 0;
  return Math.min(8, Math.trunc(depth) - 1);
}

export type PresentationBulletKind = 'none' | 'char' | 'autoNum';

/**
 * ECMA-376 Part 1 §21.1.2.4: `a:buNone` clears inherited bullets, `a:buChar` and `a:buAutoNum`
 * override inheritance, and omitting all three keeps the inherited bullet kind.
 */
export function resolvePresentationBullet(spec: {
  readonly buNone?: boolean | undefined;
  readonly buChar?: string | null | undefined;
  readonly buAutoNum?: string | null | undefined;
  readonly inherited?: PresentationBulletKind | undefined;
}): PresentationBulletKind {
  if (spec.buNone === true) return 'none';
  if (spec.buChar !== null && spec.buChar !== undefined && spec.buChar !== '') return 'char';
  if (spec.buAutoNum !== null && spec.buAutoNum !== undefined && spec.buAutoNum !== '') return 'autoNum';
  return spec.inherited ?? 'none';
}
