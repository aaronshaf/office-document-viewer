/**
 * Document-level structures (ISO 32000 §12, §14): actions, destinations, outlines, annotations, interactive forms,
 * signatures, page labels and the logical structure tree. Everything is cycle-safe and size-bounded; active content
 * (JavaScript, Launch, SubmitForm, ImportData, remote GoTo, non-allow-listed URIs) is never surfaced.
 */
import type { PdfAnnotation, PdfImagePlacement, PdfOutlineItem, PdfPathOp, PdfRect, PdfSignatureInfo } from '../../ir/types.js';
import type { AssetEntry } from '../../ir/types.js';
import { ContentInterpreter, type InterpretShared } from './contentStream.js';
import { OcgState } from './ocg.js';
import { CMYK, GRAY, RGB, rgbToHex } from './colors.js';
import { sanitizeHref } from '../../security/sanitize.js';
import {
  decodePdfTextString,
  bytesToLatin1,
  isName,
  isRef,
  isStream,
  isString,
  type PdfDict,
  type PdfObj,
} from './lexer.js';
import {
  annotFlagSet,
  annotIsPrintable,
  fieldIsReadOnly,
  FIELD_FLAG_MULTILINE,
  FIELD_FLAG_PASSWORD,
  isActiveContentAction,
  isCombField,
  isUnsafePdfAction,
  isValidByteRange,
  multiplyMatrix,
  resolveFormQuadding,
  type Matrix,
} from './specHelpers.js';
import type { PdfReader } from './xref.js';

const MAX_NODES = 100_000;

export interface ActionResult {
  readonly href?: string;
  readonly targetPage?: number;
  readonly blocked?: boolean;
}

export interface NavContext {
  readonly reader: PdfReader;
  /** Page object number → 1-based page number. */
  readonly pageByObj: ReadonlyMap<number, number>;
  readonly pageCount: number;
  readonly namedDests: () => ReadonlyMap<string, PdfObj>;
}

// ---------------------------------------------------------------- name trees

/** Flattens a name tree (`/Names` leaves, `/Kids` intermediates) with cycle and size bounds. */
export function readNameTree(reader: PdfReader, root: PdfObj | undefined, limit = 50_000): Map<string, PdfObj> {
  const out = new Map<string, PdfObj>();
  const seen = new Set<PdfDict>();
  const walk = (o: PdfObj | undefined, depth: number): void => {
    const d = reader.dict(o);
    if (d === undefined || seen.has(d) || depth > 32 || out.size >= limit) return;
    seen.add(d);
    const names = reader.array(d.m.get('Names'));
    if (names !== undefined) {
      for (let i = 0; i + 1 < names.length && out.size < limit; i += 2) {
        const k = reader.str(names[i]);
        if (k !== undefined) out.set(decodePdfTextString(k), names[i + 1] as PdfObj);
      }
    }
    for (const kid of reader.array(d.m.get('Kids')) ?? []) walk(kid, depth + 1);
  };
  walk(root, 0);
  return out;
}

/** Number tree (`/Nums`) flattened to sorted `[key, value]` pairs. */
export function readNumberTree(reader: PdfReader, root: PdfObj | undefined): Array<[number, PdfObj]> {
  const out: Array<[number, PdfObj]> = [];
  const seen = new Set<PdfDict>();
  const walk = (o: PdfObj | undefined, depth: number): void => {
    const d = reader.dict(o);
    if (d === undefined || seen.has(d) || depth > 32 || out.length >= 100_000) return;
    seen.add(d);
    const nums = reader.array(d.m.get('Nums'));
    if (nums !== undefined) {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const k = reader.num(nums[i]);
        if (k !== undefined) out.push([k, nums[i + 1] as PdfObj]);
      }
    }
    for (const kid of reader.array(d.m.get('Kids')) ?? []) walk(kid, depth + 1);
  };
  walk(root, 0);
  return out.sort((a, b) => a[0] - b[0]);
}

export function buildNamedDests(reader: PdfReader, catalog: PdfDict): Map<string, PdfObj> {
  const out = new Map<string, PdfObj>();
  const legacy = reader.dict(catalog.m.get('Dests'));
  if (legacy !== undefined) for (const [k, v] of legacy.m) out.set(k, v);
  const names = reader.dict(catalog.m.get('Names'));
  if (names !== undefined) for (const [k, v] of readNameTree(reader, names.m.get('Dests'))) out.set(k, v);
  return out;
}

// ---------------------------------------------------------------- destinations & actions

export function resolveDestPage(nav: NavContext, dest: PdfObj | undefined, depth = 0): number | undefined {
  const r = nav.reader;
  if (depth > 4) return undefined;
  let d = r.resolve(dest ?? null);
  if (isName(d)) d = nav.namedDests().get(d.v) ?? null;
  else if (isString(d)) d = nav.namedDests().get(decodePdfTextString(d.b)) ?? null;
  if (d !== null && !Array.isArray(d)) {
    const dd = r.dict(d);
    if (dd !== undefined) return resolveDestPage(nav, dd.m.get('D'), depth + 1);
    if (isName(d) || isString(d)) return resolveDestPage(nav, d, depth + 1);
    return undefined;
  }
  const arr = d as PdfObj[] | null;
  if (arr === null || arr.length === 0) return undefined;
  const first = arr[0] as PdfObj;
  if (isRef(first)) return nav.pageByObj.get(first.n);
  return undefined;
}

/** Interprets an action dictionary for a read-only viewer. Never follows `/Next` chains. */
export function interpretAction(nav: NavContext, actionObj: PdfObj | undefined): ActionResult {
  const r = nav.reader;
  const a = r.dict(actionObj);
  if (a === undefined) return {};
  const type = r.name(a.m.get('S')) ?? '';
  if (type === 'GoTo') {
    const targetPage = resolveDestPage(nav, a.m.get('D'));
    return targetPage !== undefined ? { targetPage } : {};
  }
  if (type === 'URI') {
    const raw = r.str(a.m.get('URI'));
    const uri = raw !== undefined ? bytesToLatin1(raw).trim() : '';
    if (isActiveContentAction(type, uri)) {
      r.diag.warn('PDF_UNSAFE_ACTION', 'pdf', 'Blocked an action with an executable URI', 'URI');
      return { blocked: true };
    }
    const href = sanitizeHref(uri);
    if (href === null) {
      r.diag.info('PDF_URI_REJECTED', 'pdf', 'A URI outside the allowed schemes was dropped');
      return { blocked: true };
    }
    return { href };
  }
  if (type === 'Named' || type === '') return {};
  if (isActiveContentAction(type)) {
    r.diag.warn('PDF_UNSAFE_ACTION', 'pdf', `Blocked unsafe ${type} action`, type);
    return { blocked: true };
  }
  if (isUnsafePdfAction(type)) {
    r.diag.info('PDF_ACTION_IGNORED', 'pdf', `Ignored ${type} action`, type);
    return { blocked: true };
  }
  return {};
}

// ---------------------------------------------------------------- outlines

export function readOutlines(nav: NavContext, catalog: PdfDict): PdfOutlineItem[] | undefined {
  const r = nav.reader;
  const root = r.dict(catalog.m.get('Outlines'));
  if (root === undefined) return undefined;
  const seen = new Set<PdfDict>();
  let count = 0;
  const siblings = (firstRef: PdfObj | undefined, depth: number): PdfOutlineItem[] => {
    const items: PdfOutlineItem[] = [];
    let cur: PdfObj | undefined = firstRef;
    while (cur !== undefined && cur !== null && depth <= 32 && count < MAX_NODES) {
      const d = r.dict(cur);
      if (d === undefined) break;
      if (seen.has(d)) {
        r.diag.warn('PDF_OUTLINE_CYCLE', 'pdf', 'Outline tree contains a cycle; traversal stopped');
        break;
      }
      seen.add(d);
      count += 1;
      const t = r.str(d.m.get('Title'));
      let targetPage = resolveDestPage(nav, d.m.get('Dest'));
      let href: string | undefined;
      if (d.m.has('A')) {
        const act = interpretAction(nav, d.m.get('A'));
        if (act.targetPage !== undefined) targetPage ??= act.targetPage;
        if (act.href !== undefined) href = act.href;
      }
      items.push({
        title: t !== undefined ? decodePdfTextString(t) : '',
        ...(targetPage !== undefined ? { targetPage } : {}),
        ...(href !== undefined ? { href } : {}),
        children: siblings(d.m.get('First'), depth + 1),
      });
      cur = d.m.get('Next');
    }
    return items;
  };
  return siblings(root.m.get('First'), 0);
}

// ---------------------------------------------------------------- forms

export interface FieldAttrs {
  readonly name?: string;
  readonly ft?: string;
  readonly ff: number;
  readonly value?: string;
}

/** Inherited field attributes of a widget / field via its `/Parent` chain. */
export function fieldAttrs(reader: PdfReader, d: PdfDict): FieldAttrs {
  const parts: string[] = [];
  let ft: string | undefined;
  let ff: number | undefined;
  let valueObj: PdfObj | undefined;
  const seen = new Set<PdfDict>();
  let cur: PdfDict | undefined = d;
  for (let i = 0; cur !== undefined && !seen.has(cur) && i < 32; i += 1) {
    seen.add(cur);
    const t = reader.str(cur.m.get('T'));
    if (t !== undefined) parts.unshift(decodePdfTextString(t));
    ft ??= reader.name(cur.m.get('FT'));
    ff ??= reader.num(cur.m.get('Ff'));
    if (valueObj === undefined && cur.m.has('V')) valueObj = cur.m.get('V');
    cur = reader.dict(cur.m.get('Parent'));
  }
  const v = reader.resolve(valueObj ?? null);
  const value = isString(v) ? decodePdfTextString(v.b) : isName(v) ? v.v : typeof v === 'number' ? String(v) : undefined;
  return {
    ...(parts.length > 0 ? { name: parts.join('.') } : {}),
    ...(ft !== undefined ? { ft } : {}),
    ff: Math.trunc(ff ?? 0),
    ...(value !== undefined ? { value } : {}),
  };
}

export function fieldTypeOf(a: FieldAttrs): PdfAnnotation['fieldType'] | undefined {
  switch (a.ft) {
    case 'Tx': return 'text';
    case 'Ch': return 'choice';
    case 'Sig': return 'signature';
    case 'Btn': return annotFlagSet(a.ff, 17) ? 'button' : annotFlagSet(a.ff, 16) ? 'radio' : 'checkbox';
    default: return undefined;
  }
}

export interface FormFields {
  /** Object numbers of every node reachable from `/AcroForm /Fields`. */
  readonly declared: Set<number>;
  /** Terminal widgets reachable from the form: `[objNum, dict]`. */
  readonly widgets: Array<[number, PdfDict]>;
  /** Terminal signature fields reachable from the form. */
  readonly signatureFields: PdfDict[];
  /** `/AcroForm /Q` default quadding. */
  readonly q?: number;
}

export function evaluatePdfSimpleCalc(
  op: 'SUM' | 'AVG' | 'PRD' | 'MIN' | 'MAX',
  values: readonly number[],
): number {
  if (values.length === 0) return 0;
  switch (op) {
    case 'SUM':
      return values.reduce((a, b) => a + b, 0);
    case 'PRD':
      return values.reduce((a, b) => a * b, 1);
    case 'MIN':
      return values.reduce((a, b) => (b < a ? b : a));
    case 'MAX':
      return values.reduce((a, b) => (b > a ? b : a));
    case 'AVG':
      return Math.floor(values.reduce((a, b) => a + b, 0) / values.length);
    default:
      return 0;
  }
}

const AF_SIMPLE_CALC_RE =
  /AFSimple_Calculate\s*\(\s*"(SUM|AVG|PRD|MIN|MAX)"\s*,\s*(?:new\s+Array\s*\(|\[)([^\])]*)(?:\)|\])/i;

export function parseAfSimpleCalculate(script: string): PdfAnnotation['simpleCalc'] | undefined {
  const m = AF_SIMPLE_CALC_RE.exec(script.replace(/\s+/g, ' '));
  if (m === null) return undefined;
  const op = m[1] as 'SUM' | 'AVG' | 'PRD' | 'MIN' | 'MAX';
  const sources: string[] = [];
  for (const part of (m[2] ?? '').split(',')) {
    const q = /"([^"]+)"/.exec(part) ?? /'([^']+)'/.exec(part);
    if (q !== null) sources.push(q[1] as string);
  }
  return sources.length > 0 ? { op, sources } : undefined;
}

export function parseFieldMdpFromSignature(
  reader: PdfReader,
  sigDict: PdfDict,
): PdfSignatureInfo['fieldMdp'] | undefined {
  for (const ref of reader.array(sigDict.m.get('Reference')) ?? []) {
    const rd = reader.dict(ref);
    if (rd === undefined || reader.name(rd.m.get('TransformMethod')) !== 'FieldMDP') continue;
    const tp = reader.dict(rd.m.get('TransformParams'));
    if (tp === undefined) continue;
    const actionRaw = reader.name(tp.m.get('Action'));
    const action = actionRaw === 'All' || actionRaw === 'Include' || actionRaw === 'Exclude' ? actionRaw : undefined;
    if (action === undefined) continue;
    const fields: string[] = [];
    for (const f of reader.array(tp.m.get('Fields')) ?? []) {
      const s = reader.str(f);
      if (s !== undefined) fields.push(decodePdfTextString(s));
      else {
        const n = reader.name(f);
        if (n !== undefined) fields.push(n);
      }
    }
    return { action, fields };
  }
  return undefined;
}

export function isFieldLockedByMdp(
  fieldMdp: PdfSignatureInfo['fieldMdp'] | undefined,
  fieldName: string,
): boolean {
  if (fieldMdp === undefined) return false;
  if (fieldMdp.action === 'All') return true;
  if (fieldMdp.action === 'Include') return fieldMdp.fields.includes(fieldName);
  if (fieldMdp.action === 'Exclude') return !fieldMdp.fields.includes(fieldName);
  return false;
}

export function readAcroFormCalcOrder(reader: PdfReader, catalog: PdfDict): string[] | undefined {
  const form = reader.dict(catalog.m.get('AcroForm'));
  const co = form !== undefined ? reader.array(form.m.get('CO')) : undefined;
  if (co === undefined || co.length === 0) return undefined;
  const names: string[] = [];
  for (const ref of co) {
    const d = reader.dict(ref);
    if (d === undefined) continue;
    const nm = fieldAttrs(reader, d).name;
    if (nm !== undefined) names.push(nm);
  }
  return names.length > 0 ? names : undefined;
}

export function acroFormHasXfa(reader: PdfReader, catalog: PdfDict): boolean {
  const form = reader.dict(catalog.m.get('AcroForm'));
  if (form === undefined) return false;
  const xfa = form.m.get('XFA');
  if (xfa === undefined) return false;
  const resolved = reader.resolve(xfa);
  if (resolved === null) return false;
  if (isStream(resolved)) return true;
  return Array.isArray(resolved) && resolved.length > 0;
}

export function detectDynamicXfa(reader: PdfReader, catalog: PdfDict, form: FormFields): boolean {
  if (!acroFormHasXfa(reader, catalog)) return false;
  return !form.widgets.some(([, d]) => d.m.has('P'));
}

export function applyFieldMdpLocks(
  annotations: PdfAnnotation[],
  signatures: readonly PdfSignatureInfo[],
): PdfAnnotation[] {
  const mdps = signatures.map((s) => s.fieldMdp).filter((m): m is NonNullable<typeof m> => m !== undefined);
  if (mdps.length === 0) return annotations;
  return annotations.map((a) => {
    if (a.kind !== 'widget' || a.fieldName === undefined || a.lockedBySignature) return a;
    return mdps.some((m) => isFieldLockedByMdp(m, a.fieldName as string))
      ? { ...a, lockedBySignature: true }
      : a;
  });
}

export function readAcroForm(reader: PdfReader, catalog: PdfDict): FormFields {
  const declared = new Set<number>();
  const widgets: Array<[number, PdfDict]> = [];
  const signatureFields: PdfDict[] = [];
  const form = reader.dict(catalog.m.get('AcroForm'));
  if (form === undefined) return { declared, widgets, signatureFields };
  const formQ = reader.num(form.m.get('Q'));
  const seen = new Set<PdfDict>();
  const walk = (o: PdfObj, depth: number): void => {
    if (declared.size >= MAX_NODES || depth > 32) return;
    const d = reader.dict(o);
    if (d === undefined) {
      reader.diag.warn('PDF_FIELD_DANGLING', 'pdf', 'AcroForm field list references a missing object');
      return;
    }
    if (seen.has(d)) return;
    seen.add(d);
    if (isRef(o)) declared.add(o.n);
    const kids = reader.array(d.m.get('Kids'));
    if (kids !== undefined && kids.length > 0) for (const k of kids) walk(k, depth + 1);
    const isWidget = reader.name(d.m.get('Subtype')) === 'Widget';
    if (isWidget && isRef(o)) widgets.push([o.n, d]);
    if (fieldAttrs(reader, d).ft === 'Sig' && (kids === undefined || kids.length === 0 || isWidget)) signatureFields.push(d);
  };
  for (const f of reader.array(form.m.get('Fields')) ?? []) walk(f, 0);
  return { declared, widgets, signatureFields, ...(formQ !== undefined ? { q: formQ } : {}) };
}

// ---------------------------------------------------------------- annotations

export function pageRect(base: Matrix, x0: number, y0: number, x1: number, y1: number): PdfRect {
  const pts = [
    [x0, y0], [x1, y0], [x0, y1], [x1, y1],
  ].map(([x, y]) => [base[0] * (x as number) + base[2] * (y as number) + base[4], base[1] * (x as number) + base[3] * (y as number) + base[5]]);
  const xs = pts.map((p) => p[0] as number);
  const ys = pts.map((p) => p[1] as number);
  const r = (n: number): number => Math.round(n * 1000) / 1000;
  return { x0: r(Math.min(...xs)), y0: r(Math.min(...ys)), x1: r(Math.max(...xs)), y1: r(Math.max(...ys)) };
}

/** First numeric value of `key` on the field / widget or its `/Parent` chain (cycle- and depth-bounded). */
function inheritedNumber(reader: PdfReader, d: PdfDict, key: string): number | undefined {
  const seen = new Set<PdfDict>();
  let cur: PdfDict | undefined = d;
  for (let i = 0; cur !== undefined && !seen.has(cur) && i < 32; i += 1) {
    seen.add(cur);
    if (cur.m.has(key)) return reader.num(cur.m.get(key));
    cur = reader.dict(cur.m.get('Parent'));
  }
  return undefined;
}

/** First string value of `key` on the field / widget or its `/Parent` chain (cycle- and depth-bounded). */
function resolveInheritedFieldString(reader: PdfReader, d: PdfDict, key: string): string | undefined {
  const seen = new Set<PdfDict>();
  let cur: PdfDict | undefined = d;
  for (let i = 0; cur !== undefined && !seen.has(cur) && i < 32; i += 1) {
    seen.add(cur);
    const raw = reader.str(cur.m.get(key));
    if (raw !== undefined) return decodePdfTextString(raw);
    cur = reader.dict(cur.m.get('Parent'));
  }
  return undefined;
}

/** ISO 32000-1 §12.7.3.1 `/TU` (field description / accessible name) from a widget or its `/Parent` chain. */
export function extractWidgetTu(reader: PdfReader, dict: PdfDict): string | undefined {
  return resolveInheritedFieldString(reader, dict, 'TU');
}

/** Converts an `/MK` colour array (1 = gray, 3 = RGB, 4 = CMYK components) to `#rrggbb`; other lengths yield `undefined` (transparent). */
function mkColor(reader: PdfReader, mk: PdfDict, key: string): string | undefined {
  const arr = reader.array(mk.m.get(key));
  if (arr === undefined) return undefined;
  const c = reader.numbers(arr);
  if (c.length !== arr.length) return undefined;
  switch (c.length) {
    case 1: return rgbToHex(GRAY.toRgb(c));
    case 3: return rgbToHex(RGB.toRgb(c));
    case 4: return rgbToHex(CMYK.toRgb(c));
    default: return undefined;
  }
}

const ANNOT_KINDS: Readonly<Record<string, PdfAnnotation['kind']>> = {
  Link: 'link',
  Text: 'text',
  Highlight: 'highlight',
  Underline: 'underline',
  StrikeOut: 'underline',
  FreeText: 'freetext',
  Widget: 'widget',
};

/** Visual annotation fields surfaced alongside {@link PdfAnnotation} (appearance streams, quads). */
export interface PdfAnnotationVisual {
  readonly subtype?: string;
  readonly quadPoints?: readonly number[];
  readonly appearancePaths?: readonly PdfPathOp[];
  readonly appearanceImages?: readonly PdfImagePlacement[];
  readonly appearanceAssets?: Readonly<Record<string, AssetEntry>>;
  readonly appearanceOpacity?: number;
}

function annotComponents(reader: PdfReader, d: PdfDict, key: string): string | undefined {
  const arr = reader.array(d.m.get(key));
  if (arr === undefined) return undefined;
  const c = reader.numbers(arr);
  if (c.length !== arr.length) return undefined;
  switch (c.length) {
    case 1: return rgbToHex(GRAY.toRgb(c));
    case 3: return rgbToHex(RGB.toRgb(c));
    case 4: return rgbToHex(CMYK.toRgb(c));
    default: return undefined;
  }
}

function readQuadPoints(reader: PdfReader, d: PdfDict, base: Matrix): readonly number[] | undefined {
  const qp = reader.numbers(d.m.get('QuadPoints'));
  if (qp.length < 8) return undefined;
  const out: number[] = [];
  for (let i = 0; i + 1 < qp.length; i += 2) {
    const x = qp[i] as number;
    const y = qp[i + 1] as number;
    out.push(
      base[0] * x + base[2] * y + base[4],
      base[1] * x + base[3] * y + base[5],
    );
  }
  return out.map((n) => Math.round(n * 1000) / 1000);
}

function appearanceShared(reader: PdfReader, assets: Record<string, AssetEntry>): InterpretShared {
  return {
    reader,
    ocg: new OcgState(reader, undefined),
    assets,
    fonts: new Map(),
    fontCache: new WeakMap(),
    imageIds: new Map(),
  };
}

function interpretAnnotationAppearance(
  reader: PdfReader,
  base: Matrix,
  d: PdfDict,
  rect: number[],
  assets?: Record<string, AssetEntry>,
): { paths?: PdfPathOp[]; images?: PdfImagePlacement[]; assets?: Record<string, AssetEntry> } | undefined {
  const ap = reader.dict(d.m.get('AP'));
  if (ap === undefined) return undefined;
  const nRaw = reader.resolve(ap.m.get('N') ?? null);
  let form: import('./lexer.js').PdfStream | undefined;
  if (isStream(nRaw)) {
    form = nRaw;
  } else {
    const nDict = reader.dict(nRaw);
    if (nDict === undefined) return undefined;
    const asName = reader.name(d.m.get('AS'));
    let streamObj: PdfObj | undefined = asName !== undefined ? nDict.m.get(asName) : undefined;
    if (streamObj === undefined) {
      for (const k of nDict.m.keys()) {
        if (k !== 'Off') {
          streamObj = nDict.m.get(k);
          break;
        }
      }
    }
    const resolved = reader.resolve(streamObj ?? null);
    form = isStream(resolved) ? resolved : undefined;
  }
  if (form === undefined) return undefined;
  const [x0, y0, x1, y1] = rect as [number, number, number, number];
  const matrix = reader.numbers(form.dict.m.get('Matrix'));
  const formMat: Matrix = matrix.length === 6 ? (matrix as unknown as Matrix) : [1, 0, 0, 1, 0, 0];
  const llx = Math.min(x0, x1);
  const lly = Math.min(y0, y1);
  const urx = Math.max(x0, x1);
  const ury = Math.max(y0, y1);
  // ISO 32000-1 §12.5.5: transform appearance /BBox by /Matrix, then scale/translate onto /Rect.
  let mapMat: Matrix = [1, 0, 0, 1, llx, lly];
  const bbox = reader.numbers(form.dict.m.get('BBox'));
  if (bbox.length >= 4) {
    const [bx0, by0, bx1, by1] = bbox as [number, number, number, number];
    const corners: readonly (readonly [number, number])[] = [
      [bx0, by0],
      [bx1, by0],
      [bx0, by1],
      [bx1, by1],
    ];
    let tx0 = Number.POSITIVE_INFINITY;
    let ty0 = Number.POSITIVE_INFINITY;
    let tx1 = Number.NEGATIVE_INFINITY;
    let ty1 = Number.NEGATIVE_INFINITY;
    for (const [cx, cy] of corners) {
      const tx = formMat[0] * cx + formMat[2] * cy + formMat[4];
      const ty = formMat[1] * cx + formMat[3] * cy + formMat[5];
      if (tx < tx0) tx0 = tx;
      if (ty < ty0) ty0 = ty;
      if (tx > tx1) tx1 = tx;
      if (ty > ty1) ty1 = ty;
    }
    const bw = tx1 - tx0;
    const bh = ty1 - ty0;
    if (bw > 1e-6 && bh > 1e-6) {
      const sx = (urx - llx) / bw;
      const sy = (ury - lly) / bh;
      mapMat = [sx, 0, 0, sy, llx - tx0 * sx, lly - ty0 * sy];
    }
  }
  const annotCtm = multiplyMatrix(multiplyMatrix(formMat, mapMat), base);
  const localAssets: Record<string, AssetEntry> = assets !== undefined ? { ...assets } : {};
  const shared = appearanceShared(reader, localAssets);
  const w = Math.abs(x1 - x0);
  const h = Math.abs(y1 - y0);
  const interp = new ContentInterpreter(shared, annotCtm, { widthPt: w, heightPt: h });
  try {
    const formRes = reader.dict(form.dict.m.get('Resources'));
    interp.run(reader.decoded(form), formRes);
    if (interp.out.paths.length === 0 && interp.out.images.length === 0) return undefined;
    return {
      ...(interp.out.paths.length > 0 ? { paths: interp.out.paths } : {}),
      ...(interp.out.images.length > 0 ? { images: interp.out.images } : {}),
      ...(Object.keys(localAssets).length > 0 ? { assets: localAssets } : {}),
    };
  } catch (e) {
    reader.diag.info('PDF_ANNOT_AP_FAILED', 'pdf', `Appearance stream interpretation failed: ${e instanceof Error ? e.message : 'error'}`);
    return undefined;
  }
}

export function readAnnotation(nav: NavContext, base: Matrix, o: PdfObj, form: FormFields): (PdfAnnotation & PdfAnnotationVisual) | undefined {
  const r = nav.reader;
  const d = r.dict(o);
  if (d === undefined) {
    r.diag.warn('PDF_ANNOT_DANGLING', 'pdf', 'Page /Annots references a missing object');
    return undefined;
  }
  const rect = r.numbers(d.m.get('Rect'));
  if (rect.length < 4) return undefined;
  const subtype = r.name(d.m.get('Subtype')) ?? '';
  const kind = ANNOT_KINDS[subtype] ?? 'other';
  const flagsRaw = r.num(d.m.get('F'));
  const flags = flagsRaw !== undefined ? Math.trunc(flagsRaw) : undefined;
  const rawContents = r.str(d.m.get('Contents'));
  const tu = subtype === 'Widget' ? extractWidgetTu(r, d) : undefined;
  const contents =
    tu !== undefined ? tu : rawContents !== undefined ? decodePdfTextString(rawContents) : undefined;
  const author = r.str(d.m.get('T'));

  let href: string | undefined;
  let targetPage: number | undefined;
  if (kind === 'link' || d.m.has('A') || d.m.has('Dest')) {
    if (d.m.has('Dest')) targetPage = resolveDestPage(nav, d.m.get('Dest'));
    if (d.m.has('A')) {
      const act = interpretAction(nav, d.m.get('A'));
      if (act.href !== undefined) href = act.href;
      if (act.targetPage !== undefined) targetPage ??= act.targetPage;
    }
  }
  let widget: Pick<
    PdfAnnotation,
    | 'fieldName' | 'fieldType' | 'fieldValue' | 'readOnly' | 'textAlign' | 'borderColor' | 'backgroundColor'
    | 'maxLen' | 'comb' | 'multiline' | 'password' | 'objectNumber' | 'onValue' | 'options' | 'simpleCalc'
  > = {};
  if (kind === 'widget') {
    const a = fieldAttrs(r, d);
    const fieldType = fieldTypeOf(a);
    // ISO 32000-1 §12.7.4.2 (pdf.formap.apNormalRolloverDownStates): a radio/checkbox widget's
    // own `/AS` appearance state identifies whether THIS widget is selected (vs parent `/V`).
    const ownAs = fieldType === 'radio' || fieldType === 'checkbox' ? r.name(d.m.get('AS')) : undefined;
    const effectiveValue = ownAs ?? a.value;
    let onValue: string | undefined;
    if (fieldType === 'radio' || fieldType === 'checkbox') {
      const ap = r.dict(d.m.get('AP'));
      const apN = ap !== undefined ? r.dict(ap.m.get('N')) : undefined;
      if (apN !== undefined) {
        for (const k of apN.m.keys()) {
          if (k !== 'Off') {
            onValue = k;
            break;
          }
        }
      }
      if (onValue === undefined && fieldType === 'checkbox') {
        onValue = 'Yes';
      }
    }
    let options: string[] | undefined;
    if (fieldType === 'choice') {
      const seenOpt = new Set<PdfDict>();
      let curOpt: PdfDict | undefined = d;
      let optArr: PdfObj[] | undefined;
      for (let i = 0; curOpt !== undefined && !seenOpt.has(curOpt) && i < 32; i += 1) {
        seenOpt.add(curOpt);
        const rawOpt = r.array(curOpt.m.get('Opt'));
        if (rawOpt !== undefined) {
          optArr = rawOpt;
          break;
        }
        curOpt = r.dict(curOpt.m.get('Parent'));
      }
      if (optArr !== undefined && optArr.length > 0) {
        const parsed: string[] = [];
        for (const entry of optArr.slice(0, 500)) {
          const pair = r.array(entry);
          if (pair !== undefined && pair.length >= 1) {
            const display = r.str(pair[1] ?? pair[0]);
            if (display !== undefined) parsed.push(decodePdfTextString(display));
          } else {
            const s = r.str(entry);
            if (s !== undefined) parsed.push(decodePdfTextString(s));
          }
        }
        if (parsed.length > 0) options = parsed;
      }
    }
    widget = {
      ...(a.name !== undefined ? { fieldName: a.name } : {}),
      ...(fieldType !== undefined ? { fieldType } : {}),
      ...(effectiveValue !== undefined && fieldType !== 'signature' ? { fieldValue: effectiveValue } : {}),
      ...(fieldIsReadOnly(a.ff) ? { readOnly: true } : {}),
      ...(isRef(o) ? { objectNumber: o.n } : {}),
      ...(onValue !== undefined ? { onValue } : {}),
      ...(options !== undefined ? { options } : {}),
    };
    // Appearance metadata is best-effort: malformed `/MK`, `/Q` or `/MaxLen` values are skipped, never fatal.
    const q = inheritedNumber(r, d, 'Q') ?? form.q;
    if (q !== undefined) widget = { ...widget, textAlign: resolveFormQuadding(Math.trunc(q)) };
    const mk = r.dict(d.m.get('MK'));
    if (mk !== undefined) {
      const borderColor = mkColor(r, mk, 'BC');
      const backgroundColor = mkColor(r, mk, 'BG');
      if (borderColor !== undefined) widget = { ...widget, borderColor };
      if (backgroundColor !== undefined) widget = { ...widget, backgroundColor };
    }
    const aa = r.dict(d.m.get('AA'));
    const cObj = aa?.m.get('C');
    let calcRaw: Uint8Array | undefined = cObj !== undefined ? r.str(cObj) : undefined;
    if (calcRaw === undefined && cObj !== undefined) {
      const cDict = r.dict(cObj);
      if (cDict !== undefined && r.name(cDict.m.get('S')) === 'JavaScript') {
        const jsObj = cDict.m.get('JS');
        calcRaw = r.str(jsObj);
        if (calcRaw === undefined) {
          const jsStream = r.stream(jsObj);
          if (jsStream !== undefined) calcRaw = r.decoded(jsStream).subarray(0, 1 << 16);
        }
      }
    }
    if (calcRaw !== undefined) {
      const simpleCalc = parseAfSimpleCalculate(decodePdfTextString(calcRaw));
      if (simpleCalc !== undefined) widget = { ...widget, simpleCalc };
    }
    if (fieldType === 'text') {
      const rawMax = inheritedNumber(r, d, 'MaxLen');
      const maxLen = rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 1 ? Math.trunc(rawMax) : undefined;
      if (maxLen !== undefined) widget = { ...widget, maxLen };
      if (isCombField(a.ff, maxLen)) widget = { ...widget, comb: true };
      if (annotFlagSet(a.ff, FIELD_FLAG_MULTILINE)) widget = { ...widget, multiline: true };
      if (annotFlagSet(a.ff, FIELD_FLAG_PASSWORD)) widget = { ...widget, password: true };
    }
    if (isRef(o) && !form.declared.has(o.n)) {
      r.diag.warn('PDF_ORPHAN_WIDGET', 'pdf', 'A widget annotation is not part of the AcroForm field tree');
    }
  }
  const pageBox = pageRect(base, rect[0] as number, rect[1] as number, rect[2] as number, rect[3] as number);
  const strokeColor = annotComponents(r, d, 'C');
  const interiorColor = annotComponents(r, d, 'IC');
  const quadPoints = readQuadPoints(r, d, base);
  const ca = r.num(d.m.get('CA'));
  const appearance = interpretAnnotationAppearance(r, base, d, rect, undefined);
  const borderArray = r.array(d.m.get('Border'));
  const borderWidth = borderArray !== undefined && borderArray.length >= 3 ? r.num(borderArray[2]) : undefined;

  let extraBorder = strokeColor;
  let extraBg = interiorColor;
  if (kind === 'widget' && extraBorder === undefined) extraBorder = widget.borderColor;
  if (kind === 'widget' && extraBg === undefined) extraBg = widget.backgroundColor;
  if (kind === 'link' && extraBorder === undefined && strokeColor !== undefined) extraBorder = strokeColor;

  return {
    kind,
    rect: pageBox,
    ...(href !== undefined ? { href } : {}),
    ...(targetPage !== undefined ? { targetPage } : {}),
    ...(contents !== undefined ? { contents } : {}),
    ...(tu !== undefined ? { tuLabel: tu } : {}),
    ...(author !== undefined && kind !== 'widget' ? { author: decodePdfTextString(author) } : {}),
    ...(flags !== undefined && annotFlagSet(flags, 2) ? { hidden: true } : {}),
    ...(flags !== undefined ? { printable: annotIsPrintable(flags) } : {}),
    ...(flags !== undefined && annotFlagSet(flags, 6) ? { noView: true } : {}),
    ...(subtype !== '' && !ANNOT_KINDS[subtype] ? { subtype } : subtype !== '' ? { subtype } : {}),
    ...(quadPoints !== undefined ? { quadPoints } : {}),
    ...(appearance?.paths !== undefined ? { appearancePaths: appearance.paths } : {}),
    ...(appearance?.images !== undefined ? { appearanceImages: appearance.images } : {}),
    ...(appearance?.assets !== undefined ? { appearanceAssets: appearance.assets } : {}),
    ...(ca !== undefined && ca < 1 ? { appearanceOpacity: ca } : {}),
    ...widget,
    ...(kind !== 'widget' && extraBorder !== undefined ? { borderColor: extraBorder } : {}),
    ...(kind !== 'widget' && extraBg !== undefined ? { backgroundColor: extraBg } : {}),
    ...(kind === 'link' && borderWidth !== undefined && borderWidth > 0 && widget.borderColor === undefined && extraBorder !== undefined
      ? { borderColor: extraBorder }
      : {}),
  };
}

// ---------------------------------------------------------------- signatures

export function readSignature(reader: PdfReader, sigObj: PdfObj | undefined, fileLength: number): PdfSignatureInfo | undefined {
  const d = reader.dict(sigObj);
  if (d === undefined) return undefined;
  const text = (k: string): string | undefined => {
    const s = reader.str(d.m.get(k));
    return s !== undefined ? decodePdfTextString(s) : undefined;
  };
  const br = reader.numbers(d.m.get('ByteRange'));
  const byteRangeValid = br.length === 4 && isValidByteRange(br[0] as number, br[1] as number, br[2] as number, br[3] as number, fileLength);
  let docMdpP: 1 | 2 | 3 | undefined;
  for (const ref of reader.array(d.m.get('Reference')) ?? []) {
    const rd = reader.dict(ref);
    if (rd !== undefined && reader.name(rd.m.get('TransformMethod')) === 'DocMDP') {
      const tp = reader.dict(rd.m.get('TransformParams'));
      const p = tp !== undefined ? reader.num(tp.m.get('P')) : undefined;
      docMdpP = p === 1 || p === 3 ? p : 2;
    }
  }
  const subFilter = reader.name(d.m.get('SubFilter'));
  const fieldMdp = parseFieldMdpFromSignature(reader, d);
  const name = text('Name');
  const reason = text('Reason');
  const location = text('Location');
  return {
    ...(name !== undefined ? { name } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(location !== undefined ? { location } : {}),
    byteRangeValid,
    ...(docMdpP !== undefined ? { docMdpP } : {}),
    ...(subFilter !== undefined ? { subFilter } : {}),
    ...(subFilter === 'ETSI.RFC3161' ? { isDocTimeStamp: true } : {}),
    ...(fieldMdp !== undefined ? { fieldMdp } : {}),
  };
}

// ---------------------------------------------------------------- page labels

function toRoman(n: number, upper: boolean): string {
  const t: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  let v = n;
  for (const [k, s] of t) while (v >= k) { out += s; v -= k; }
  return upper ? out.toUpperCase() : out;
}

function toAlpha(n: number, upper: boolean): string {
  const letter = String.fromCharCode((upper ? 65 : 97) + ((n - 1) % 26));
  return letter.repeat(Math.floor((n - 1) / 26) + 1);
}

/** `/PageLabels` number tree → label of the page at 0-based `index`. */
export function pageLabelAt(reader: PdfReader, ranges: ReadonlyArray<[number, PdfObj]>, index: number): string | undefined {
  let hit: [number, PdfObj] | undefined;
  for (const e of ranges) if (e[0] <= index) hit = e;
  if (hit === undefined) return undefined;
  const d = reader.dict(hit[1]);
  if (d === undefined) return undefined;
  const style = reader.name(d.m.get('S'));
  const prefixRaw = reader.str(d.m.get('P'));
  const prefix = prefixRaw !== undefined ? decodePdfTextString(prefixRaw) : '';
  const start = Math.max(1, Math.trunc(reader.num(d.m.get('St')) ?? 1));
  const n = start + (index - hit[0]);
  switch (style) {
    case 'D': return `${prefix}${n}`;
    case 'R': return `${prefix}${toRoman(n, true)}`;
    case 'r': return `${prefix}${toRoman(n, false)}`;
    case 'A': return `${prefix}${toAlpha(n, true)}`;
    case 'a': return `${prefix}${toAlpha(n, false)}`;
    default: return prefix === '' ? undefined : prefix;
  }
}

// ---------------------------------------------------------------- structure tree

export interface PdfStructTableAttrs {
  readonly scope?: 'Row' | 'Column' | 'Both';
  readonly colSpan?: number;
  readonly rowSpan?: number;
}

export interface PdfStructObjRef {
  readonly pageObjNum: number;
  readonly objNum: number;
  readonly role?: string;
}

export interface StructInfo {
  /** page object number (0 when unknown) → MCID → structure role. */
  readonly roles: Map<number, Map<number, string>>;
  /** page object number → MCID → ISO 32000-1 §14.8.5.7 table cell attributes. */
  readonly tableAttrs: Map<number, Map<number, PdfStructTableAttrs>>;
  /** MCID references: `[pageObjNum or 0, mcid]`. */
  readonly mcidRefs: Array<[number, number]>;
  readonly objRefs: readonly PdfStructObjRef[];
  readonly danglingObjects: number;
}

export function readStructTree(reader: PdfReader, catalog: PdfDict): StructInfo | undefined {
  const root = reader.dict(catalog.m.get('StructTreeRoot'));
  if (root === undefined) return undefined;
  const roleMap = reader.dict(root.m.get('RoleMap'));
  const roles = new Map<number, Map<number, string>>();
  const tableAttrs = new Map<number, Map<number, PdfStructTableAttrs>>();
  const mcidRefs: Array<[number, number]> = [];
  const objRefs: PdfStructObjRef[] = [];
  let dangling = 0;
  let count = 0;
  const seen = new Set<PdfDict>();
  const mapRole = (s: string): string => {
    let cur = s;
    for (let i = 0; i < 8; i += 1) {
      const next = roleMap !== undefined ? reader.name(roleMap.m.get(cur)) : undefined;
      if (next === undefined || next === cur) break;
      cur = next;
    }
    return cur;
  };
  const mergeTableAttrs = (
    base: PdfStructTableAttrs | undefined,
    next: PdfStructTableAttrs | undefined,
  ): PdfStructTableAttrs | undefined => {
    if (next === undefined) return base;
    if (base === undefined) return next;
    return {
      ...base,
      ...next,
    };
  };
  const parseTableAttrsFromDict = (ad: PdfDict): PdfStructTableAttrs | undefined => {
    const scopeName = reader.name(ad.m.get('Scope'));
    const scope =
      scopeName === 'Row' || scopeName === 'Column' || scopeName === 'Both' ? scopeName : undefined;
    const colSpanRaw = reader.num(ad.m.get('ColSpan'));
    const rowSpanRaw = reader.num(ad.m.get('RowSpan'));
    const colSpan =
      colSpanRaw !== undefined && colSpanRaw > 0 && Number.isFinite(colSpanRaw)
        ? Math.trunc(colSpanRaw)
        : undefined;
    const rowSpan =
      rowSpanRaw !== undefined && rowSpanRaw > 0 && Number.isFinite(rowSpanRaw)
        ? Math.trunc(rowSpanRaw)
        : undefined;
    if (scope === undefined && colSpan === undefined && rowSpan === undefined) return undefined;
    return {
      ...(scope !== undefined ? { scope } : {}),
      ...(colSpan !== undefined ? { colSpan } : {}),
      ...(rowSpan !== undefined ? { rowSpan } : {}),
    };
  };
  const tableAttrsForElement = (
    d: PdfDict,
    elementRole: string | undefined,
    inherited: PdfStructTableAttrs | undefined,
  ): PdfStructTableAttrs | undefined => {
    const a = d.m.get('A');
    const dicts: PdfDict[] = [];
    const single = reader.dict(a ?? null);
    if (single !== undefined) dicts.push(single);
    else for (const e of reader.array(a) ?? []) {
      const ad = reader.dict(e);
      if (ad !== undefined) dicts.push(ad);
    }
    let merged = inherited;
    for (const ad of dicts) {
      const oName = reader.name(ad.m.get('O'));
      const applies =
        oName === 'Table' || (oName === undefined && (elementRole === 'TH' || elementRole === 'TD'));
      if (!applies) continue;
      merged = mergeTableAttrs(merged, parseTableAttrsFromDict(ad));
    }
    return merged;
  };
  const assign = (
    page: number,
    mcid: number,
    role: string | undefined,
    attrs: PdfStructTableAttrs | undefined,
  ): void => {
    mcidRefs.push([page, mcid]);
    if (role !== undefined) {
      let m = roles.get(page);
      if (m === undefined) {
        m = new Map();
        roles.set(page, m);
      }
      m.set(mcid, role);
    }
    if (attrs !== undefined) {
      let m = tableAttrs.get(page);
      if (m === undefined) {
        m = new Map();
        tableAttrs.set(page, m);
      }
      m.set(mcid, attrs);
    }
  };
  const visit = (
    o: PdfObj,
    role: string | undefined,
    page: number,
    depth: number,
    inheritedTable: PdfStructTableAttrs | undefined,
  ): void => {
    if (depth > 64 || count > MAX_NODES) return;
    count += 1;
    let cur: PdfObj = o;
    if (isRef(cur)) {
      const resolved = reader.resolve(cur);
      if (resolved === null) {
        dangling += 1;
        reader.diag.warn('PDF_STRUCT_DANGLING', 'pdf', 'Structure tree references a missing object');
        return;
      }
      cur = resolved;
    }
    if (typeof cur === 'number') {
      assign(page, Math.trunc(cur), role, inheritedTable);
      return;
    }
    if (Array.isArray(cur)) {
      for (const e of cur) visit(e, role, page, depth + 1, inheritedTable);
      return;
    }
    const d = reader.dict(cur);
    if (d === undefined || seen.has(d)) return;
    seen.add(d);
    const pg = d.m.get('Pg');
    const pgNum = isRef(pg ?? null) ? (pg as { n: number }).n : page;
    const type = reader.name(d.m.get('Type'));
    if (type === 'MCR') {
      const m = reader.num(d.m.get('MCID'));
      if (m !== undefined) assign(pgNum, Math.trunc(m), role, inheritedTable);
      return;
    }
    if (type === 'OBJR') {
      const obj = d.m.get('Obj');
      if (isRef(obj)) {
        objRefs.push({
          pageObjNum: pgNum,
          objNum: obj.n,
          ...(role !== undefined ? { role } : {}),
        });
      }
      return;
    }
    const s = reader.name(d.m.get('S'));
    const nextRole = s !== undefined ? mapRole(s) : role;
    const childTable = tableAttrsForElement(d, nextRole, inheritedTable);
    const k = d.m.get('K');
    if (k !== undefined) visit(k, nextRole, pgNum, depth + 1, childTable);
  };
  const k = root.m.get('K');
  if (k !== undefined) visit(k, undefined, 0, 0, undefined);
  return { roles, tableAttrs, mcidRefs, objRefs, danglingObjects: dangling };
}

