/**
 * MS-ODRAWXML ink extensions shared by PPTX / DOCX:
 *
 * - `msink:context` ink-analysis trees nested in `inkml:traceGroup/annotationXML/emma:interpretation` (§2.11);
 * - `iact:actions` ink replay / edit timelines (§2.21);
 * - extended `inkml:brushProperty` names — `inkEffects`, `anchorX`, `anchorY`, `scaleFactor` (§2.30).
 *
 * Pure parsers over {@link XmlElement}; malformed values are dropped (never thrown) so a hostile InkML part cannot abort a load.
 */
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';

/** Ink-related namespaces: `msink` (analysis context), `iact` (ink actions), `ink2016` (textured brushes). */
export const DML_INK_EXT_NAMESPACES = {
  msink: NS.msink,
  iact: NS.iact,
  ink2016: NS.aink16,
} as const;

/** `ST_KnownCtxNodeType` — the 23 built-in context node categories. */
export const KNOWN_CTX_NODE_TYPES = [
  'root',
  'unclassifiedInk',
  'writingRegion',
  'analysisHint',
  'object',
  'inkDrawing',
  'image',
  'paragraph',
  'line',
  'inkBullet',
  'inkWord',
  'textWord',
  'customRecognizer',
  'mathRegion',
  'mathEquation',
  'mathStruct',
  'mathSymbol',
  'mathIdentifier',
  'mathOperator',
  'mathNumber',
  'nonInkDrawing',
  'groupNode',
  'mixedDrawing',
] as const;
export type KnownCtxNodeType = (typeof KNOWN_CTX_NODE_TYPES)[number];

/** `ST_KnownSemanticType` — the 11 built-in semantic annotation tokens. */
export const KNOWN_SEMANTIC_TYPES = [
  'none',
  'underline',
  'strikethrough',
  'highlight',
  'scratchOut',
  'verticalRange',
  'callout',
  'enclosure',
  'comment',
  'container',
  'connector',
] as const;
export type KnownSemanticType = (typeof KNOWN_SEMANTIC_TYPES)[number];

/** `ST_InkEffectsType` — textured ink presets (`none` + 9). */
export const INK_EFFECTS_TYPES = ['none', 'pencil', 'rainbow', 'galaxy', 'gold', 'silver', 'lava', 'ocean', 'rosegold', 'bronze'] as const;
export type InkEffectsType = (typeof INK_EFFECTS_TYPES)[number];

const KNOWN_CTX_SET: ReadonlySet<string> = new Set(KNOWN_CTX_NODE_TYPES);
const KNOWN_SEMANTIC_SET: ReadonlySet<string> = new Set(KNOWN_SEMANTIC_TYPES);
const INK_EFFECTS_SET: ReadonlySet<string> = new Set(INK_EFFECTS_TYPES);

// ---------------------------------------------------------------------------
// ST_Point / ST_Points / ST_Guid (Himetric)
// ---------------------------------------------------------------------------

export interface HimetricPoint {
  readonly x: number;
  readonly y: number;
}

/** `ST_Guid`: braced RFC 4122 hex UUID (`{8-4-4-4-12}`). Parsed case-insensitively, normalized to upper case. */
export function parseGuid(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  return /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/.test(t) ? t.toUpperCase() : undefined;
}

/** `ST_Point` (`-?[0-9]+,-?[0-9]+`): signed integer x,y in Himetric units (1/1000 cm = 10 µm). */
export function parseHimetricPoint(raw: string | undefined): HimetricPoint | undefined {
  if (raw === undefined) return undefined;
  const m = /^(-?\d+),(-?\d+)$/.exec(raw.trim());
  if (m === null) return undefined;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) ? { x, y } : undefined;
}

/** `ST_Points`: whitespace-delimited list of zero or more `ST_Point`s. Any malformed token invalidates the list. */
export function parseHimetricPoints(raw: string | undefined): readonly HimetricPoint[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  const out: HimetricPoint[] = [];
  for (const token of trimmed.split(/\s+/)) {
    const p = parseHimetricPoint(token);
    if (p === undefined) return undefined;
    out.push(p);
  }
  return out;
}

/** Himetric units (1/1000 cm) → points: `v * 72 / 2540`. */
export function himetricToPt(v: number): number {
  return (v * 72) / 2540;
}

// ---------------------------------------------------------------------------
// msink:context tree
// ---------------------------------------------------------------------------

export type CtxNodeTypeKind = 'known' | 'guid';

export type CtxLinkRef = { readonly kind: 'guid'; readonly value: string } | { readonly kind: 'shapeId'; readonly value: number };

export interface CtxLink {
  /** `to` = origin (arrow tail), `from` = target (arrow head), `with` = undirected association. */
  readonly direction?: 'to' | 'from' | 'with';
  readonly ref?: CtxLinkRef;
}

export interface CtxProperty {
  /** Property tag (`ST_Guid`). */
  readonly type: string;
  /** Opaque `hexBinary` payload, upper-case. */
  readonly hex: string;
  readonly bytes: Uint8Array;
}

export type SemanticTypeValue = KnownSemanticType | number;

export interface CtxNode {
  readonly type: string;
  readonly typeKind: CtxNodeTypeKind;
  readonly id?: string;
  readonly rotatedBoundingBox?: readonly HimetricPoint[];
  readonly properties: readonly CtxProperty[];
  readonly sourceLinks: readonly CtxLink[];
  readonly destinationLinks: readonly CtxLink[];
  /** `paragraph` only. */
  readonly paragraph?: { readonly alignmentLevel: number; readonly contentType: number };
  /** `line` only (each defaults to `0,0`). */
  readonly line?: {
    readonly ascender: readonly HimetricPoint[];
    readonly descender: readonly HimetricPoint[];
    readonly baseline: readonly HimetricPoint[];
    readonly midline: readonly HimetricPoint[];
  };
  /** `customRecognizer` only. */
  readonly customRecognizerId?: string;
  /** `mathEquation` → `mathML`; `mathStruct` → `mathStruct`; `mathSymbol` → `mathSymbol`. */
  readonly math?: { readonly mathML?: string; readonly mathStruct?: string; readonly mathSymbol?: string };
  /** `inkDrawing` / `nonInkDrawing` / `mixedDrawing`. */
  readonly drawing?: {
    readonly beginModifierType: string;
    readonly endModifierType: string;
    readonly rotationAngle: number;
    readonly hotPoints?: readonly HimetricPoint[];
    readonly centroid?: HimetricPoint;
    readonly shapeName: string;
    /** `nonInkDrawing` only. */
    readonly shapeGeometry?: readonly HimetricPoint[];
  };
  /** `writingRegion` or a drawing node: known token or custom unsigned id (default `none`). */
  readonly semanticType?: SemanticTypeValue;
  /** Attributes present on the element but not permitted for its `@type` (preserved for diagnostics, never interpreted). */
  readonly ignoredAttrs: readonly string[];
}

export interface InkTraceGroupContext {
  /** `xml:id` of the traceGroup, when present. */
  readonly id?: string;
  /** `msink:context` nodes found via `annotationXML → emma:interpretation → msink:context`. */
  readonly contexts: readonly CtxNode[];
  readonly children: readonly InkTraceGroupContext[];
}

export interface InkContextTree {
  readonly traceGroups: readonly InkTraceGroupContext[];
}

const DRAWING_TYPES: ReadonlySet<string> = new Set(['inkDrawing', 'nonInkDrawing', 'mixedDrawing']);

/** Attribute → node types that may carry it. Everything else on `msink:context` is common (`type`, `id`, `rotatedBoundingBox`). */
const GATED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  alignmentLevel: new Set(['paragraph']),
  contentType: new Set(['paragraph']),
  ascender: new Set(['line']),
  descender: new Set(['line']),
  baseline: new Set(['line']),
  midline: new Set(['line']),
  customRecognizerId: new Set(['customRecognizer']),
  mathML: new Set(['mathEquation']),
  mathStruct: new Set(['mathStruct']),
  mathSymbol: new Set(['mathSymbol']),
  beginModifierType: DRAWING_TYPES,
  endModifierType: DRAWING_TYPES,
  rotationAngle: DRAWING_TYPES,
  hotPoints: DRAWING_TYPES,
  centroid: DRAWING_TYPES,
  shapeName: DRAWING_TYPES,
  shapeGeometry: new Set(['nonInkDrawing']),
  semanticType: new Set(['writingRegion', 'inkDrawing', 'nonInkDrawing', 'mixedDrawing']),
};

function parseIntAttr(raw: string | undefined, dflt: number): number {
  if (raw === undefined || !/^-?\d+$/.test(raw.trim())) return dflt;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : dflt;
}

function pointsOrDefault(raw: string | undefined): readonly HimetricPoint[] {
  return parseHimetricPoints(raw) ?? [{ x: 0, y: 0 }];
}

function parseSemanticType(raw: string | undefined): SemanticTypeValue {
  if (raw === undefined) return 'none';
  const t = raw.trim();
  if (KNOWN_SEMANTIC_SET.has(t)) return t as KnownSemanticType;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (Number.isSafeInteger(n)) return n;
  }
  return 'none';
}

function parseCtxLink(el: XmlElement): CtxLink {
  const dir = getAttr(el, null, 'direction')?.trim();
  const direction = dir === 'to' || dir === 'from' || dir === 'with' ? dir : undefined;
  const rawRef = getAttr(el, null, 'ref')?.trim();
  let ref: CtxLinkRef | undefined;
  if (rawRef !== undefined) {
    const guid = parseGuid(rawRef);
    if (guid !== undefined) ref = { kind: 'guid', value: guid };
    else if (/^\d+$/.test(rawRef) && Number.isSafeInteger(Number(rawRef))) ref = { kind: 'shapeId', value: Number(rawRef) };
  }
  return { ...(direction !== undefined ? { direction } : {}), ...(ref !== undefined ? { ref } : {}) };
}

function parseCtxProperty(el: XmlElement): CtxProperty | undefined {
  const type = parseGuid(getAttr(el, null, 'type'));
  const hex = textContent(el).replace(/\s+/g, '').toUpperCase();
  if (type === undefined || hex.length % 2 !== 0 || !/^[0-9A-F]*$/.test(hex)) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return { type, hex, bytes };
}

/**
 * One `msink:context` (`CT_CtxNode`). `@type` is required; other attributes are interpreted only when permitted for that
 * type (the rest are listed in `ignoredAttrs`). Returns `undefined` when `@type` is neither a known token nor a braced GUID.
 */
export function parseCtxNode(el: XmlElement): CtxNode | undefined {
  const rawType = getAttr(el, null, 'type')?.trim();
  if (rawType === undefined) return undefined;
  let type: string;
  let typeKind: CtxNodeTypeKind;
  if (KNOWN_CTX_SET.has(rawType)) {
    type = rawType;
    typeKind = 'known';
  } else {
    const guid = parseGuid(rawType);
    if (guid === undefined) return undefined;
    type = guid;
    typeKind = 'guid';
  }
  const attr = (name: string): string | undefined => getAttr(el, null, name);
  const ignoredAttrs: string[] = [];
  for (const a of el.attrs) {
    if (a.ns !== null) continue;
    const gate = GATED_ATTRS[a.localName];
    if (gate !== undefined && !gate.has(type)) ignoredAttrs.push(a.localName);
  }

  const id = parseGuid(attr('id'));
  const bbox = parseHimetricPoints(attr('rotatedBoundingBox'));
  const properties = childElements(el, NS.msink, 'property').flatMap((p) => {
    const parsed = parseCtxProperty(p);
    return parsed === undefined ? [] : [parsed];
  });
  const sourceLinks = childElements(el, NS.msink, 'sourceLink').map(parseCtxLink);
  const destinationLinks = childElements(el, NS.msink, 'destinationLink').map(parseCtxLink);

  const isDrawing = DRAWING_TYPES.has(type);
  const hotPoints = isDrawing ? parseHimetricPoints(attr('hotPoints')) : undefined;
  const centroid = isDrawing ? parseHimetricPoint(attr('centroid')) : undefined;
  const shapeGeometry = type === 'nonInkDrawing' ? parseHimetricPoints(attr('shapeGeometry')) : undefined;
  const customRecognizerId = type === 'customRecognizer' ? parseGuid(attr('customRecognizerId')) : undefined;
  const mathML = type === 'mathEquation' ? (attr('mathML') ?? '') : undefined;
  const mathStruct = type === 'mathStruct' ? (attr('mathStruct') ?? '') : undefined;
  const mathSymbol = type === 'mathSymbol' ? (attr('mathSymbol') ?? '') : undefined;

  return {
    type,
    typeKind,
    ...(id !== undefined ? { id } : {}),
    ...(bbox !== undefined ? { rotatedBoundingBox: bbox } : {}),
    properties,
    sourceLinks,
    destinationLinks,
    ...(type === 'paragraph'
      ? { paragraph: { alignmentLevel: parseIntAttr(attr('alignmentLevel'), 0), contentType: parseIntAttr(attr('contentType'), 0) } }
      : {}),
    ...(type === 'line'
      ? {
          line: {
            ascender: pointsOrDefault(attr('ascender')),
            descender: pointsOrDefault(attr('descender')),
            baseline: pointsOrDefault(attr('baseline')),
            midline: pointsOrDefault(attr('midline')),
          },
        }
      : {}),
    ...(customRecognizerId !== undefined ? { customRecognizerId } : {}),
    ...(mathML !== undefined || mathStruct !== undefined || mathSymbol !== undefined
      ? {
          math: {
            ...(mathML !== undefined ? { mathML } : {}),
            ...(mathStruct !== undefined ? { mathStruct } : {}),
            ...(mathSymbol !== undefined ? { mathSymbol } : {}),
          },
        }
      : {}),
    ...(isDrawing
      ? {
          drawing: {
            beginModifierType: attr('beginModifierType') ?? '',
            endModifierType: attr('endModifierType') ?? '',
            rotationAngle: parseIntAttr(attr('rotationAngle'), 0),
            ...(hotPoints !== undefined ? { hotPoints } : {}),
            ...(centroid !== undefined ? { centroid } : {}),
            shapeName: attr('shapeName') ?? '',
            ...(shapeGeometry !== undefined ? { shapeGeometry } : {}),
          },
        }
      : {}),
    ...(type === 'writingRegion' || isDrawing ? { semanticType: parseSemanticType(attr('semanticType')) } : {}),
    ignoredAttrs,
  };
}

function contextsOfTraceGroup(group: XmlElement): CtxNode[] {
  const out: CtxNode[] = [];
  for (const ann of childElements(group, NS.inkml, 'annotationXML')) {
    for (const interp of collect(ann, NS.emma, 'interpretation')) {
      for (const ctx of childElements(interp, NS.msink, 'context')) {
        const node = parseCtxNode(ctx);
        if (node !== undefined) out.push(node);
      }
    }
  }
  return out;
}

/** Descendants matching `(ns, localName)`, not descending into a match. */
function collect(root: XmlElement, ns: string, localName: string, out: XmlElement[] = []): XmlElement[] {
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.ns === ns && child.localName === localName) out.push(child);
    else collect(child, ns, localName, out);
  }
  return out;
}

function walkTraceGroup(group: XmlElement, depth: number): InkTraceGroupContext {
  const id = getAttr(group, NS.xml, 'id');
  return {
    ...(id !== undefined ? { id } : {}),
    contexts: contextsOfTraceGroup(group),
    children: depth >= 64 ? [] : childElements(group, NS.inkml, 'traceGroup').map((g) => walkTraceGroup(g, depth + 1)),
  };
}

/**
 * Walks `inkml:traceGroup → inkml:annotationXML → emma:interpretation → msink:context` below `rootEl` (an `inkml:ink`, a
 * `inkml:traceGroup`, or any wrapper). Nested traceGroups form the logical hierarchy
 * (`writingRegion → paragraph → line → inkWord`, `mathRegion → mathEquation → …`).
 */
export function parseInkContextTree(rootEl: XmlElement): InkContextTree {
  if (rootEl.ns === NS.inkml && rootEl.localName === 'traceGroup') return { traceGroups: [walkTraceGroup(rootEl, 0)] };
  const groups = collectTopTraceGroups(rootEl);
  return { traceGroups: groups.map((g) => walkTraceGroup(g, 0)) };
}

function collectTopTraceGroups(root: XmlElement, out: XmlElement[] = []): XmlElement[] {
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.ns === NS.inkml && child.localName === 'traceGroup') out.push(child);
    else collectTopTraceGroups(child, out);
  }
  return out;
}

/** Flattens a context tree depth-first (document order). */
export function flattenCtxNodes(tree: InkContextTree): CtxNode[] {
  const out: CtxNode[] = [];
  const visit = (g: InkTraceGroupContext): void => {
    out.push(...g.contexts);
    g.children.forEach(visit);
  };
  tree.traceGroups.forEach(visit);
  return out;
}

// ---------------------------------------------------------------------------
// iact:actions
// ---------------------------------------------------------------------------

export const RESERVED_ACTION_TYPES = ['add', 'remove', 'transform'] as const;
export type ReservedActionType = (typeof RESERVED_ACTION_TYPES)[number];
export const RESERVED_DATA_NAMES = ['stroke', 'path', 'target'] as const;

export interface InkActionTrace {
  readonly kind: 'trace' | 'traceView';
  readonly id?: string;
  /** Raw `inkml:trace` sample text. */
  readonly data?: string;
  /** `inkml:traceView/@traceDataRef`. */
  readonly traceDataRef?: string;
}

export interface InkActionData {
  readonly kind: 'data';
  readonly xmlId: string;
  /** `ST_DataName`; default `stroke`. */
  readonly name: string;
  /** Referenced existing data (`@ref`), default `''`. */
  readonly ref: string;
  /** `inkml:CT_Matrix` numbers of the `transform` child. */
  readonly transform?: readonly number[];
  readonly traces: readonly InkActionTrace[];
}

export interface InkActionDataGroup {
  readonly kind: 'group';
  readonly xmlId: string;
  readonly name: string;
  readonly data: readonly InkActionData[];
}

export interface InkActionProperty {
  readonly name: string;
  /** Default `ink`. */
  readonly value: string;
}

export interface InkAction {
  readonly kind: 'action';
  readonly xmlId: string;
  /** `ST_ActionType`: reserved (`add`/`remove`/`transform`) or any user string. */
  readonly type: string;
  readonly reserved: boolean;
  readonly startTime: number;
  readonly properties: readonly InkActionProperty[];
  readonly data: readonly (InkActionData | InkActionDataGroup)[];
  /** `dataType` property (`ink` | `pointEraser` | `strokeEraser`); default `ink`. */
  readonly dataType: 'ink' | 'pointEraser' | 'strokeEraser' | string;
  /** `style = instant`: apply immediately, ignoring per-sample timing. */
  readonly instant: boolean;
  /** `false` when a reserved type lacks its required named data parameters. */
  readonly valid: boolean;
  readonly problem?: string;
}

export interface InkActionGroup {
  readonly kind: 'actionGroup';
  readonly xmlId: string;
  readonly type: string;
  readonly startTime: number;
  readonly actions: readonly InkAction[];
}

export interface InkActions {
  readonly lengthUnit?: string;
  readonly timeUnit?: string;
  readonly xmlId: string;
  /** `inkml:definitions` child, untouched. */
  readonly definitions?: XmlElement;
  /** Actions and groups sorted (stable) by ascending `startTime`. */
  readonly entries: readonly (InkAction | InkActionGroup)[];
  /** Human-readable validation problems (missing required attributes, malformed children). */
  readonly issues: readonly string[];
}

function parseDecimal(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^-?\d+(?:\.\d+)?$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

function parseMatrix(el: XmlElement | undefined): readonly number[] | undefined {
  if (el === undefined) return undefined;
  const holder = findDescendant(el, NS.inkml, 'matrix') ?? el;
  const nums = textContent(holder)
    .split(/[\s,]+/)
    .filter((s) => s !== '')
    .map(Number);
  return nums.length > 0 && nums.every(Number.isFinite) ? nums : undefined;
}

function parseActionData(el: XmlElement): InkActionData {
  const traces: InkActionTrace[] = [];
  for (const child of childElements(el, NS.inkml)) {
    if (child.localName === 'trace') {
      const id = getAttr(child, NS.xml, 'id');
      traces.push({ kind: 'trace', ...(id !== undefined ? { id } : {}), data: textContent(child).trim() });
    } else if (child.localName === 'traceView') {
      const ref = getAttrLocal(child, 'traceDataRef');
      traces.push({ kind: 'traceView', ...(ref !== undefined ? { traceDataRef: ref } : {}) });
    }
  }
  const transform = parseMatrix(childElements(el, NS.inkml, 'transform')[0] ?? childElements(el, NS.iact, 'transform')[0]);
  return {
    kind: 'data',
    xmlId: getAttr(el, NS.xml, 'id') ?? '',
    name: getAttr(el, null, 'name') ?? 'stroke',
    ref: getAttr(el, null, 'ref') ?? '',
    ...(transform !== undefined ? { transform } : {}),
    traces,
  };
}

function parseActionDataGroup(el: XmlElement): InkActionDataGroup {
  return {
    kind: 'group',
    xmlId: getAttr(el, NS.xml, 'id') ?? '',
    name: getAttr(el, null, 'name') ?? 'stroke',
    data: childElements(el, NS.iact, 'actionData').map(parseActionData),
  };
}

function validateReserved(type: string, data: readonly (InkActionData | InkActionDataGroup)[]): string | undefined {
  const names = data.map((d) => d.name);
  switch (type) {
    case 'add':
      return data.length === 1 && (names[0] === 'stroke' || names[0] === 'path') ? undefined : "add requires one actionData named 'stroke' or 'path'";
    case 'remove':
      return data.length === 1 && names[0] === 'stroke' ? undefined : "remove requires one actionData named 'stroke'";
    case 'transform':
      return data.length === 2 && names.includes('target') && names.includes('path') ? undefined : "transform requires actionData named 'target' and 'path'";
    default:
      return undefined; // ST_ActionTypeUser: arbitrary custom actions are allowed
  }
}

function parseAction(el: XmlElement, issues: string[]): InkAction | undefined {
  const type = getAttr(el, null, 'type');
  const startTime = parseDecimal(getAttr(el, null, 'startTime'));
  if (type === undefined || startTime === undefined) {
    issues.push('action missing required type/startTime');
    return undefined;
  }
  const properties: InkActionProperty[] = childElements(el, NS.iact, 'property').flatMap((p) => {
    const name = getAttr(p, null, 'name');
    return name === undefined ? [] : [{ name, value: getAttr(p, null, 'value') ?? 'ink' }];
  });
  const data: (InkActionData | InkActionDataGroup)[] = [];
  for (const child of childElements(el, NS.iact)) {
    if (child.localName === 'actionData') data.push(parseActionData(child));
    else if (child.localName === 'actionDataGroup') data.push(parseActionDataGroup(child));
  }
  const reserved = (RESERVED_ACTION_TYPES as readonly string[]).includes(type);
  const problem = reserved ? validateReserved(type, data) : undefined;
  const dataType = properties.find((p) => p.name === 'dataType')?.value ?? 'ink';
  const instant = properties.some((p) => p.name === 'style' && p.value === 'instant');
  if (problem !== undefined) issues.push(problem);
  return {
    kind: 'action',
    xmlId: getAttr(el, NS.xml, 'id') ?? '',
    type,
    reserved,
    startTime,
    properties,
    data,
    dataType,
    instant,
    valid: problem === undefined,
    ...(problem !== undefined ? { problem } : {}),
  };
}

/** `iact:actions` (`CT_Actions`): root units, `startTime`-ordered actions / action groups with validated reserved types. */
export function parseInkActions(actionsEl: XmlElement): InkActions {
  const issues: string[] = [];
  const lengthUnit = getAttr(actionsEl, null, 'lengthUnit');
  const timeUnit = getAttr(actionsEl, null, 'timeUnit');
  if (lengthUnit === undefined) issues.push('actions missing required lengthUnit');
  if (timeUnit === undefined) issues.push('actions missing required timeUnit');
  const definitions = childElements(actionsEl, NS.inkml, 'definitions')[0];
  const entries: (InkAction | InkActionGroup)[] = [];
  for (const child of childElements(actionsEl, NS.iact)) {
    if (child.localName === 'action') {
      const a = parseAction(child, issues);
      if (a !== undefined) entries.push(a);
    } else if (child.localName === 'actionGroup') {
      const type = getAttr(child, null, 'type');
      const startTime = parseDecimal(getAttr(child, null, 'startTime'));
      if (type === undefined || startTime === undefined) {
        issues.push('actionGroup missing required type/startTime');
        continue;
      }
      const actions = childElements(child, NS.iact, 'action').flatMap((a) => {
        const parsed = parseAction(a, issues);
        return parsed === undefined ? [] : [parsed];
      });
      if (actions.length === 0) issues.push('actionGroup requires at least one action');
      entries.push({ kind: 'actionGroup', xmlId: getAttr(child, NS.xml, 'id') ?? '', type, startTime, actions });
    }
  }
  const sorted = entries.map((e, i) => ({ e, i })).sort((a, b) => a.e.startTime - b.e.startTime || a.i - b.i).map((x) => x.e);
  return {
    ...(lengthUnit !== undefined ? { lengthUnit } : {}),
    ...(timeUnit !== undefined ? { timeUnit } : {}),
    xmlId: getAttr(actionsEl, NS.xml, 'id') ?? '',
    ...(definitions !== undefined ? { definitions } : {}),
    entries: sorted,
    issues,
  };
}

// ---------------------------------------------------------------------------
// Extended brush properties
// ---------------------------------------------------------------------------

export interface ExtendedBrushProperties {
  /** Textured ink preset; unknown / omitted → `none`. */
  readonly inkEffects: InkEffectsType;
  /** Horizontal texture offset from the left edge, Himetric units (default 0). */
  readonly anchorX: number;
  /** Vertical texture offset from the top edge, Himetric units (default 0). */
  readonly anchorY: number;
  /** Texture zoom factor (1.0 = 100%), default 0.5. */
  readonly scaleFactor: number;
}

/**
 * Reads the extended `inkml:brushProperty` names from an `inkml:brush` (or a single `inkml:brushProperty`).
 * Unknown / malformed values keep their defaults: `inkEffects='none'`, `anchorX=0`, `anchorY=0`, `scaleFactor=0.5`.
 */
export function parseExtendedBrushProperties(brushEl: XmlElement): ExtendedBrushProperties {
  const props = brushEl.localName === 'brushProperty' ? [brushEl] : childElements(brushEl, NS.inkml, 'brushProperty');
  let inkEffects: InkEffectsType = 'none';
  let anchorX = 0;
  let anchorY = 0;
  let scaleFactor = 0.5;
  for (const p of props) {
    const name = getAttr(p, null, 'name');
    const value = getAttr(p, null, 'value')?.trim();
    if (value === undefined) continue;
    const num = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(value) ? Number(value) : undefined;
    switch (name) {
      case 'inkEffects':
        inkEffects = INK_EFFECTS_SET.has(value) ? (value as InkEffectsType) : 'none';
        break;
      case 'anchorX':
        if (num !== undefined && Number.isFinite(num)) anchorX = num;
        break;
      case 'anchorY':
        if (num !== undefined && Number.isFinite(num)) anchorY = num;
        break;
      case 'scaleFactor':
        if (num !== undefined && Number.isFinite(num) && num > 0) scaleFactor = num;
        break;
      default:
        break;
    }
  }
  return { inkEffects, anchorX, anchorY, scaleFactor };
}
