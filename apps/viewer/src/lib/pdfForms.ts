import type { PdfAnnotation, PdfDocumentIR } from '@office-document-viewer/core';

/**
 * Client-side PDF AcroForm state.
 *
 * The renderer (`@office-document-viewer/renderer`) emits real HTML controls for editable widgets
 * (`.odv-pdf-field-control`) and reports edits through `odv-form-change` events. This module owns what
 * the renderer deliberately does not: the document-keyed value store (optionally persisted in
 * `sessionStorage`), radio-group exclusivity in that store, value restoration into re-mounted /
 * lazily-hydrated pages (theme, mode and zoom changes), accessible names for read-only widget slots,
 * print-time DOM synchronisation, and the portable JSON export of filled values.
 */

/** Field values keyed by `obj:<objectNumber>` (preferred) or the fully-qualified field name. */
export type PdfFormValues = Record<string, string | boolean>;

export type PdfFormFieldType = 'text' | 'checkbox' | 'radio' | 'choice';

export interface PdfFormField {
  /** Store key: `obj:<objectNumber>` when known, otherwise the field name. */
  readonly key: string;
  readonly fieldName: string;
  readonly fieldType: PdfFormFieldType;
  readonly pageNumber: number;
  readonly objectNumber?: number;
  readonly label: string;
  readonly readOnly: boolean;
  /** Locked by a `/FieldMDP` signature transform; always rendered read-only. */
  readonly lockedBySignature?: boolean;
  readonly comb: boolean;
  readonly multiline: boolean;
  readonly maxLen?: number;
  /** Non-`/Off` appearance state for checkbox / radio widgets. */
  readonly onValue?: string;
  readonly options?: readonly string[];
  /** Value stored in the PDF itself (before any local edit). */
  readonly initialValue: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_PREFIX = 'odv:pdf-form:v1:';
const MAX_STORED_VALUE_CHARS = 100_000;
const MAX_STORED_FIELDS = 5_000;

// ---------------------------------------------------------------------------
// Field discovery
// ---------------------------------------------------------------------------

/** Store key of one widget annotation. */
export function pdfWidgetKey(annot: Pick<PdfAnnotation, 'objectNumber' | 'fieldName'>): string {
  if (annot.objectNumber !== undefined) {
    return `obj:${annot.objectNumber}`;
  }
  return annot.fieldName ?? '';
}

function isFormFieldType(value: string | undefined): value is PdfFormFieldType {
  return value === 'text' || value === 'checkbox' || value === 'radio' || value === 'choice';
}

function fieldLabel(annot: PdfAnnotation): string {
  const candidates = [annot.tuLabel, annot.contents, annot.inferredLabel, annot.fieldName];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  return '';
}

/** Lists every visible, fillable (or read-only) AcroForm widget of a PDF, in page order. */
export function listPdfFormFields(doc: PdfDocumentIR): PdfFormField[] {
  const out: PdfFormField[] = [];
  for (const page of doc.pages) {
    for (const annot of page.annotations) {
      if (
        annot.kind !== 'widget' ||
        annot.hidden === true ||
        annot.noView === true ||
        !isFormFieldType(annot.fieldType)
      ) {
        continue;
      }
      const key = pdfWidgetKey(annot);
      if (key === '') {
        continue;
      }
      out.push({
        key,
        fieldName: annot.fieldName ?? '',
        fieldType: annot.fieldType,
        pageNumber: page.pageNumber,
        ...(annot.objectNumber !== undefined ? { objectNumber: annot.objectNumber } : {}),
        label: fieldLabel(annot),
        readOnly: annot.readOnly === true || annot.lockedBySignature === true,
        ...(annot.lockedBySignature === true ? { lockedBySignature: true } : {}),
        comb: annot.comb === true && annot.maxLen !== undefined && annot.maxLen > 0,
        multiline: annot.multiline === true,
        ...(annot.maxLen !== undefined && annot.maxLen > 0 ? { maxLen: annot.maxLen } : {}),
        ...(annot.onValue !== undefined ? { onValue: annot.onValue } : {}),
        ...(annot.options !== undefined ? { options: annot.options } : {}),
        initialValue: annot.fieldValue ?? '',
      });
    }
  }
  return out;
}

/** `true` when the document has at least one widget the user can fill in. */
export function hasFillablePdfFields(doc: PdfDocumentIR): boolean {
  return listPdfFormFields(doc).some((field) => !field.readOnly);
}

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

function isRadioOn(field: PdfFormField, value: string | boolean | undefined): boolean {
  if (value === undefined) {
    return field.initialValue !== '' && field.initialValue.toLowerCase() !== 'off';
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return value !== '' && value.toLowerCase() !== 'off' && (field.onValue === undefined || value === field.onValue);
}

/**
 * Returns a new value record with one field changed. Selecting a radio button deselects (`false`) every
 * other widget of the same radio group, so the store never holds two simultaneous "on" siblings.
 * Values are clamped to the field's `maxLen` (code points) and unknown keys are stored verbatim.
 */
export function applyPdfFormChange(
  fields: readonly PdfFormField[],
  values: Readonly<PdfFormValues>,
  key: string,
  value: string | boolean,
): PdfFormValues {
  const next: PdfFormValues = { ...values };
  const field = fields.find((f) => f.key === key);
  if (field === undefined) {
    next[key] = value;
    return next;
  }
  if (field.readOnly) {
    return next;
  }
  if (field.fieldType === 'radio') {
    const selected = typeof value === 'boolean' ? value : isRadioOn(field, value);
    if (selected) {
      for (const sibling of fields) {
        if (sibling.fieldType === 'radio' && sibling.fieldName === field.fieldName && sibling.key !== key) {
          next[sibling.key] = false;
        }
      }
      next[key] = field.onValue ?? (typeof value === 'string' && value !== '' ? value : 'On');
    } else {
      next[key] = false;
    }
    return next;
  }
  if (field.fieldType === 'checkbox') {
    next[key] = typeof value === 'boolean' ? value : isRadioOn(field, value);
    return next;
  }
  let text = typeof value === 'boolean' ? (value ? 'Yes' : '') : value;
  if (field.maxLen !== undefined) {
    text = Array.from(text).slice(0, field.maxLen).join('');
  }
  next[key] = text;
  return next;
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

function defaultSessionStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Coerces untrusted JSON into a bounded `PdfFormValues` (drops non-string/boolean values). */
export function sanitizePdfFormValues(raw: unknown): PdfFormValues {
  const out: PdfFormValues = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_STORED_FIELDS) {
      break;
    }
    if (key === '' || key.length > 512 || key === '__proto__') {
      continue;
    }
    if (typeof value === 'boolean') {
      out[key] = value;
      count += 1;
    } else if (typeof value === 'string') {
      out[key] = value.slice(0, MAX_STORED_VALUE_CHARS);
      count += 1;
    }
  }
  return out;
}

export function loadPdfFormValues(
  docKey: string,
  storage: StorageLike | null = defaultSessionStorage(),
): PdfFormValues {
  if (storage === null) {
    return {};
  }
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${docKey}`);
    if (raw === null || raw === '') {
      return {};
    }
    return sanitizePdfFormValues(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function savePdfFormValues(
  docKey: string,
  values: Readonly<PdfFormValues>,
  storage: StorageLike | null = defaultSessionStorage(),
): void {
  if (storage === null) {
    return;
  }
  try {
    if (Object.keys(values).length === 0) {
      storage.removeItem(`${STORAGE_PREFIX}${docKey}`);
      return;
    }
    storage.setItem(`${STORAGE_PREFIX}${docKey}`, JSON.stringify(values));
  } catch {
    // Quota / private-mode restrictions: the in-memory state still works.
  }
}

export function clearPdfFormValues(
  docKey: string,
  storage: StorageLike | null = defaultSessionStorage(),
): void {
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(`${STORAGE_PREFIX}${docKey}`);
  } catch {
    // Ignore storage failures.
  }
}

// ---------------------------------------------------------------------------
// Declarative calculations (AFSimple_Calculate)
// ---------------------------------------------------------------------------

/** Parses a form value as a number the way `AFMakeNumber` does (thousands separators / currency tolerated). */
function parseCalcNumber(value: string | boolean): number | null {
  if (typeof value === 'boolean') {
    return null;
  }
  const cleaned = value.replace(/[\s,$€£¥]/g, '');
  if (cleaned === '' || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) {
    return null;
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function formatCalcNumber(n: number): string {
  // Round away binary floating-point noise (0.1 + 0.2) before stringifying.
  return String(Number(n.toFixed(10)));
}

function applyCalcOp(op: 'SUM' | 'AVG' | 'PRD' | 'MIN' | 'MAX', nums: readonly number[]): string {
  if (nums.length === 0) {
    return op === 'SUM' ? '0' : '';
  }
  switch (op) {
    case 'SUM':
      return formatCalcNumber(nums.reduce((a, b) => a + b, 0));
    case 'AVG':
      return formatCalcNumber(nums.reduce((a, b) => a + b, 0) / nums.length);
    case 'PRD':
      return formatCalcNumber(nums.reduce((a, b) => a * b, 1));
    case 'MIN':
      return formatCalcNumber(Math.min(...nums));
    case 'MAX':
      return formatCalcNumber(Math.max(...nums));
  }
}

/**
 * Re-evaluates every declarative `AFSimple_Calculate` field (`SUM` / `AVG` / `PRD` / `MIN` / `MAX`) against
 * the current form values, in the document's `/CO` calculation order (falling back to page order for
 * widgets that carry `simpleCalc` but are not listed), so chained calculations settle in one pass.
 * Pure and `eval`-free: the formulas were parsed to data by the core. Returns the same object when no
 * calculated value changed.
 */
export function recomputeCalculatedFormValues(
  doc: PdfDocumentIR,
  values: Readonly<PdfFormValues>,
): PdfFormValues {
  const calcWidgets = new Map<string, PdfAnnotation>();
  for (const page of doc.pages) {
    for (const annot of page.annotations) {
      if (annot.kind === 'widget' && annot.simpleCalc !== undefined && annot.fieldName !== undefined) {
        if (!calcWidgets.has(annot.fieldName)) {
          calcWidgets.set(annot.fieldName, annot);
        }
      }
    }
  }
  if (calcWidgets.size === 0) {
    return values as PdfFormValues;
  }
  const order: string[] = [];
  for (const name of doc.calcOrder ?? []) {
    if (calcWidgets.has(name) && !order.includes(name)) {
      order.push(name);
    }
  }
  for (const name of calcWidgets.keys()) {
    if (!order.includes(name)) {
      order.push(name);
    }
  }

  const fields = listPdfFormFields(doc);
  let next: PdfFormValues = { ...values };
  let changed = false;
  for (const name of order) {
    const calc = calcWidgets.get(name)?.simpleCalc;
    if (calc === undefined) {
      continue;
    }
    const nums: number[] = [];
    for (const source of calc.sources) {
      const sourceField = fields.find((f) => f.fieldName === source);
      if (sourceField === undefined) {
        continue;
      }
      const n = parseCalcNumber(effectiveValue(sourceField, next));
      if (n !== null) {
        nums.push(n);
      }
    }
    const result = applyCalcOp(calc.op, nums);
    for (const target of fields) {
      if (target.fieldName === name && effectiveValue(target, next) !== result) {
        next = { ...next, [target.key]: result };
        changed = true;
      }
    }
  }
  return changed ? next : (values as PdfFormValues);
}

// ---------------------------------------------------------------------------
// JSON export
// ---------------------------------------------------------------------------

/** Effective value of one field: the local edit when present, otherwise the value stored in the PDF. */
function effectiveValue(field: PdfFormField, values: Readonly<PdfFormValues>): string | boolean {
  const edited = values[field.key] ?? (field.fieldName !== '' ? values[field.fieldName] : undefined);
  if (field.fieldType === 'checkbox') {
    if (edited === undefined) {
      return field.initialValue !== '' && field.initialValue.toLowerCase() !== 'off';
    }
    return typeof edited === 'boolean' ? edited : isRadioOn(field, edited);
  }
  if (field.fieldType === 'radio') {
    return isRadioOn(field, edited);
  }
  if (edited === undefined) {
    return field.initialValue;
  }
  return typeof edited === 'boolean' ? (edited ? 'Yes' : '') : edited;
}

/**
 * Serialises the current form state as JSON: one entry per field with its name, type, page and effective
 * value. Radio groups collapse to one entry holding the selected option (or `null`).
 */
export function exportPdfFormValuesJson(doc: PdfDocumentIR, values: Readonly<PdfFormValues>): string {
  const fields = listPdfFormFields(doc);
  const entries: Array<Record<string, unknown>> = [];
  const seenRadioGroups = new Set<string>();
  for (const field of fields) {
    if (field.fieldType === 'radio') {
      if (seenRadioGroups.has(field.fieldName)) {
        continue;
      }
      seenRadioGroups.add(field.fieldName);
      const group = fields.filter((f) => f.fieldType === 'radio' && f.fieldName === field.fieldName);
      const selected = group.find((f) => effectiveValue(f, values) === true);
      entries.push({
        name: field.fieldName,
        type: 'radio',
        page: field.pageNumber,
        value: selected === undefined ? null : (selected.onValue ?? 'On'),
        options: group.map((f) => f.onValue ?? 'On'),
      });
      continue;
    }
    const entry: Record<string, unknown> = {
      name: field.fieldName !== '' ? field.fieldName : field.key,
      type: field.fieldType,
      page: field.pageNumber,
      value: effectiveValue(field, values),
    };
    if (field.label !== '' && field.label !== field.fieldName) {
      entry.label = field.label;
    }
    if (field.readOnly) {
      entry.readOnly = true;
    }
    entries.push(entry);
  }
  return JSON.stringify(
    {
      version: 1,
      format: 'odv-pdf-form-values',
      title: doc.metadata.title ?? null,
      exportedAt: new Date().toISOString(),
      fields: entries,
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// DOM enhancement
// ---------------------------------------------------------------------------

const WIDGET_SELECTOR = '.odv-pdf-annot-widget, .odv-pdf-widget';
const CONTROL_SELECTOR = '.odv-pdf-field-control';

function controlKey(el: HTMLElement): string {
  return el.dataset.fieldKey ?? el.dataset.fieldName ?? '';
}

/** Writes one stored value into one rendered control without emitting a change event. */
export function syncPdfControl(el: HTMLElement, value: string | boolean): void {
  const role = el.getAttribute('role');
  if (role === 'checkbox') {
    const checked = value === true || (typeof value === 'string' && value !== '' && value.toLowerCase() !== 'off');
    el.setAttribute('aria-checked', checked ? 'true' : 'false');
    el.dataset.fieldChecked = checked ? 'true' : 'false';
    el.textContent = checked ? '✓' : '';
    return;
  }
  if (role === 'radio') {
    const onValue = el.dataset.fieldOnValue ?? 'On';
    const selected = value === true || value === onValue;
    el.setAttribute('aria-checked', selected ? 'true' : 'false');
    el.dataset.fieldChecked = selected ? 'true' : 'false';
    el.textContent = selected ? '●' : '';
    return;
  }
  const text = typeof value === 'boolean' ? (value ? 'Yes' : '') : value;
  if (el.classList.contains('odv-pdf-annot-comb')) {
    const input = el.querySelector<HTMLInputElement>('.odv-pdf-comb-input');
    if (input !== null) {
      input.value = text;
    }
    const chars = Array.from(text);
    el.querySelectorAll<HTMLElement>('.odv-pdf-comb-cell').forEach((cell, idx) => {
      cell.textContent = chars[idx] ?? '';
    });
    return;
  }
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    el.value = text;
  }
}

function inheritFieldTraits(el: HTMLElement, field: PdfFormField | undefined): void {
  if (field === undefined) {
    return;
  }
  const combInput = el.querySelector<HTMLInputElement>('.odv-pdf-comb-input');
  if (combInput !== null) {
    if (field.maxLen !== undefined && combInput.maxLength !== field.maxLen) {
      combInput.maxLength = field.maxLen;
    }
    if (field.readOnly) {
      combInput.readOnly = true;
      combInput.setAttribute('aria-readonly', 'true');
    }
    if (field.label !== '' && !combInput.hasAttribute('aria-label')) {
      combInput.setAttribute('aria-label', field.label);
    }
    return;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (field.maxLen !== undefined && el.maxLength !== field.maxLen) {
      el.maxLength = field.maxLen;
    }
    if (field.readOnly) {
      el.readOnly = true;
      el.setAttribute('aria-readonly', 'true');
    }
  } else if (field.readOnly && (el instanceof HTMLSelectElement || el instanceof HTMLButtonElement)) {
    // Selects and checkbox / radio buttons have no `readOnly`; `disabled` blocks edits (e.g. /FieldMDP locks).
    el.disabled = true;
    el.setAttribute('aria-disabled', 'true');
  }
  if (field.lockedBySignature === true) {
    el.dataset.fieldLocked = 'true';
  }
  if (field.label !== '' && !el.hasAttribute('aria-label')) {
    el.setAttribute('aria-label', field.label);
  }
}

/** Read-only widgets render as static slots; give them an accessible role, name and read-only state. */
function labelStaticWidget(el: HTMLElement, byName: ReadonlyMap<string, PdfFormField>): void {
  if (el.dataset.odvFormEnhanced === 'true') {
    return;
  }
  const name = el.dataset.fieldName ?? '';
  const field = name !== '' ? byName.get(name) : undefined;
  if (field === undefined) {
    return;
  }
  el.dataset.odvFormEnhanced = 'true';
  if (!el.hasAttribute('role')) {
    el.setAttribute(
      'role',
      field.fieldType === 'checkbox' ? 'checkbox' : field.fieldType === 'radio' ? 'radio' : field.fieldType === 'choice' ? 'combobox' : 'textbox',
    );
  }
  el.setAttribute('aria-readonly', 'true');
  if (field.fieldType === 'checkbox' || field.fieldType === 'radio') {
    el.setAttribute('aria-checked', el.dataset.fieldChecked === 'true' ? 'true' : 'false');
  }
  if (field.label !== '' && !el.hasAttribute('aria-label')) {
    el.setAttribute('aria-label', field.label);
  }
}

/** Copies live control state into attributes so print / serialisation sees what the user typed. */
export function syncPdfFormDomForPrint(container: ParentNode): void {
  for (const input of container.querySelectorAll<HTMLInputElement>('input.odv-pdf-field-control, input.odv-pdf-comb-input')) {
    input.setAttribute('value', input.value);
  }
  for (const area of container.querySelectorAll<HTMLTextAreaElement>('textarea.odv-pdf-field-control')) {
    area.textContent = area.value;
  }
  for (const select of container.querySelectorAll<HTMLSelectElement>('select.odv-pdf-field-control')) {
    for (const option of Array.from(select.options)) {
      if (option.selected) {
        option.setAttribute('selected', '');
      } else {
        option.removeAttribute('selected');
      }
    }
  }
}

/**
 * Enhances the rendered widget slots inside `container` (a PDF page stage) and keeps them in sync with
 * `state`. Returns a disposer that removes every listener / observer.
 *
 * - Restores stored values into controls, including pages hydrated lazily after attach (MutationObserver).
 * - Mirrors `odv-form-change` events into `state` (with radio-group exclusivity) and reports them through
 *   `onChange`.
 * - Applies `maxLength` (comb), `readOnly` and accessible names; labels static read-only slots.
 * - Syncs live values into the DOM on `beforeprint` so `window.print()` keeps filled values.
 */
export function attachInteractivePdfForms(
  container: HTMLElement,
  doc: PdfDocumentIR,
  state: PdfFormValues,
  onChange: (next: PdfFormValues) => void,
): () => void {
  const fields = listPdfFormFields(doc);
  const byKey = new Map(fields.map((field) => [field.key, field] as const));
  const byName = new Map<string, PdfFormField>();
  for (const field of fields) {
    if (field.fieldName !== '' && !byName.has(field.fieldName)) {
      byName.set(field.fieldName, field);
    }
  }
  let current: PdfFormValues = { ...state };
  let suppressObserver = false;

  const enhance = (root: ParentNode): void => {
    suppressObserver = true;
    try {
      for (const el of root.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)) {
        const key = controlKey(el);
        if (key === '') {
          continue;
        }
        inheritFieldTraits(el, byKey.get(key) ?? byName.get(el.dataset.fieldName ?? ''));
        if (el.dataset.odvFormRestored === 'true') {
          continue;
        }
        el.dataset.odvFormRestored = 'true';
        const stored = current[key];
        if (stored !== undefined) {
          syncPdfControl(el, stored);
        }
      }
      for (const el of root.querySelectorAll<HTMLElement>(WIDGET_SELECTOR)) {
        if (!el.matches(CONTROL_SELECTOR)) {
          labelStaticWidget(el, byName);
        }
      }
    } finally {
      // Let the observer's pending records (caused by our own writes) drain before re-arming.
      queueMicrotask(() => {
        suppressObserver = false;
      });
    }
  };

  enhance(container);

  const onFormChange = (event: Event): void => {
    const detail = (event as CustomEvent<{ readonly key?: unknown; readonly value?: unknown }>).detail;
    if (
      detail === null ||
      typeof detail !== 'object' ||
      typeof detail.key !== 'string' ||
      detail.key === '' ||
      (typeof detail.value !== 'string' && typeof detail.value !== 'boolean')
    ) {
      return;
    }
    const key = detail.key;
    const before = current;
    current = recomputeCalculatedFormValues(doc, applyPdfFormChange(fields, current, key, detail.value));
    // Keep sibling radio widgets (already cleared visually by the renderer) and live-calculated fields
    // consistent with the store.
    for (const [storeKey, storeValue] of Object.entries(current)) {
      if (before[storeKey] !== storeValue && storeKey !== key) {
        for (const el of container.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)) {
          if (controlKey(el) === storeKey) {
            syncPdfControl(el, storeValue);
          }
        }
        // Read-only calculated fields render as static slots without a stable key: match by field name.
        const changedField = byKey.get(storeKey);
        if (changedField !== undefined && changedField.fieldName !== '' && typeof storeValue === 'string') {
          for (const el of container.querySelectorAll<HTMLElement>(WIDGET_SELECTOR)) {
            if (
              !el.matches(CONTROL_SELECTOR) &&
              el.dataset.fieldName === changedField.fieldName &&
              !el.classList.contains('odv-pdf-annot-comb')
            ) {
              el.textContent = storeValue;
              if (storeValue === '') {
                el.dataset.fieldEmpty = 'true';
              } else {
                delete el.dataset.fieldEmpty;
              }
            }
          }
        }
      }
    }
    onChange({ ...current });
  };
  container.addEventListener('odv-form-change', onFormChange);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((records) => {
      if (suppressObserver) {
        return;
      }
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof HTMLElement) {
            if (node.matches(WIDGET_SELECTOR)) {
              enhance(node.parentElement ?? container);
            } else if (node.querySelector(WIDGET_SELECTOR) !== null) {
              enhance(node);
            }
          }
        }
      }
    });
    observer.observe(container, { childList: true, subtree: true });
  }

  const onBeforePrint = (): void => {
    syncPdfFormDomForPrint(container);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeprint', onBeforePrint);
  }

  return () => {
    container.removeEventListener('odv-form-change', onFormChange);
    observer?.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeprint', onBeforePrint);
    }
  };
}
