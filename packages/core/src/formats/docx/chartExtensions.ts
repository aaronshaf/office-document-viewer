/**
 * DrawingML chart 2014–2017 extensions (MS-ODRAWXML §2.22 / §2.23 / §2.33 / §2.44):
 * `c16` category-filter exceptions, `c16ac` multi-level string literals, `c16r2:formatCode2`,
 * and `c16r3:dispNaAsBlank`.
 *
 * Pure functions over parsed {@link XmlElement} trees. Dispatch is by namespace, not local name:
 * the 2014 and 2017 `CT_BooleanFalse` types share a name but live in distinct namespaces.
 */
import { NS } from '../../xml/namespaces.js';
import { childElements, firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';

/** The four chart extension namespaces under schemas.microsoft.com. */
export const DML_CHART16_EXT_NAMESPACES = {
  /** `office/drawing/2014/chart` (`c16`). */
  c16: NS.c16,
  /** `office/drawing/2014/chart/ac` (`c16ac`). */
  c16ac: NS.c16ac,
  /** `office/drawing/2015/06/chart` (`c16r2`). */
  c16r2: NS.c16r2,
  /** `office/drawing/2017/03/chart` (`c16r3`). */
  c16r3: NS.c16r3,
} as const;

const CHART16_URIS: ReadonlySet<string> = new Set(Object.values(DML_CHART16_EXT_NAMESPACES));

/** `true` when `uri` is one of the four namespaces in {@link DML_CHART16_EXT_NAMESPACES}. */
export function isChart16ExtNamespace(uri: string | null | undefined): boolean {
  return uri !== null && uri !== undefined && CHART16_URIS.has(uri);
}

export interface Chart16CategoryFilterException {
  /** Opaque GUID (`CT_ChartUniqueID/@val`); compared for equality without case-folding. */
  readonly uniqueId: string;
  readonly spPr?: XmlElement;
  readonly explosion?: number;
  readonly invertIfNegative?: boolean;
  readonly bubble3D?: boolean;
  readonly marker?: XmlElement;
  readonly markerSymbol?: string;
  readonly dLbl?: XmlElement;
}

export interface Chart16NumDim {
  readonly type?: string;
  readonly values: readonly number[];
}

export interface Chart16StrDim {
  readonly type?: string;
  readonly values: readonly string[];
}

export interface Chart16Datalist {
  readonly numDims: readonly Chart16NumDim[];
  readonly strDims: readonly Chart16StrDim[];
}

export interface Chart16PivotOptions {
  /** `CT_BooleanFalse`: absent `@val` is false; mere presence does not enable the option. */
  readonly showExpandCollapseFieldButtons: boolean;
}

export interface Chart16DataDisplayOptions {
  /** `CT_BooleanFalse` in the 2017 namespace. */
  readonly dispNaAsBlank: boolean;
}

export interface Chart16Extensions {
  readonly categoryFilterExceptions: readonly Chart16CategoryFilterException[];
  readonly uniqueId?: string;
  readonly pivotOptions16?: Chart16PivotOptions;
  readonly datalist?: Chart16Datalist;
  /** `CT_LiteralDataChart/@val`: chart stored as literals without formula references. */
  readonly literalDataChart?: boolean;
  readonly filteredNumCache?: XmlElement;
  readonly filteredStrCache?: XmlElement;
  readonly filteredMultiLvlStrCache?: XmlElement;
  readonly multiLvlStrLit?: XmlElement;
  readonly formatCode2?: string;
  readonly dataDisplayOptions16?: Chart16DataDisplayOptions;
  /** `ptidx` → uniqueID GUID for the series (`c16:datapointuniqueidmap`). */
  readonly dataPointUniqueIdMap: ReadonlyMap<number, string>;
  /** `c:pivotSource` present on the chart space (needed for pivot expand/collapse buttons). */
  readonly hasPivotSource: boolean;
  readonly dropZonesVisible?: boolean;
}

function localEq(el: XmlElement, name: string): boolean {
  return el.localName.toLowerCase() === name.toLowerCase();
}

function walk(root: XmlElement, visit: (el: XmlElement) => void): void {
  visit(root);
  for (const c of root.children) {
    if (c.type === 'element') walk(c, visit);
  }
}

function collectByNs(root: XmlElement, ns: string, localName: string): XmlElement[] {
  const out: XmlElement[] = [];
  walk(root, (el) => {
    if (el.ns === ns && localEq(el, localName)) out.push(el);
  });
  return out;
}

function firstByNs(root: XmlElement, ns: string, localName: string): XmlElement | undefined {
  return collectByNs(root, ns, localName)[0];
}

function attrVal(el: XmlElement | undefined, name = 'val'): string | undefined {
  if (el === undefined) return undefined;
  return getAttr(el, null, name) ?? getAttrLocal(el, name);
}

function childLocal(el: XmlElement | undefined, name: string): XmlElement | undefined {
  if (el === undefined) return undefined;
  for (const c of el.children) {
    if (c.type === 'element' && localEq(c, name)) return c;
  }
  return undefined;
}

function childrenLocal(el: XmlElement | undefined, name: string): XmlElement[] {
  if (el === undefined) return [];
  return el.children.filter((c): c is XmlElement => c.type === 'element' && localEq(c, name));
}

/**
 * `CT_BooleanFalse` (`@val` optional xsd:boolean). Default when absent is **false**; the element's
 * mere presence does not switch the option on. Accepted lexical forms: `0` / `1` / `true` / `false`.
 *
 * The 2014 (`c16`) and 2017 (`c16r3`) namespaces each declare this type; callers dispatch by namespace.
 */
export function parseBooleanFalse(el: XmlElement | undefined): boolean {
  if (el === undefined) return false;
  const raw = attrVal(el);
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return false;
}

/** Core-chart `CT_Boolean`: a present element with no `@val` is true. */
export function parseChartBoolean(el: XmlElement | undefined): boolean | undefined {
  if (el === undefined) return undefined;
  const raw = attrVal(el);
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  if (v === '0' || v === 'false') return false;
  return true;
}

/**
 * `CT_ChartUniqueID`: empty element with a required `val` attribute. Treated as an opaque string;
 * not reformatted or case-folded before matching.
 */
export function parseChartUniqueId(el: XmlElement | undefined): string | undefined {
  const val = attrVal(el);
  return val === undefined || val === '' ? undefined : val;
}

function parseUnsignedInt(el: XmlElement | undefined): number | undefined {
  const raw = attrVal(el);
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseException(el: XmlElement): Chart16CategoryFilterException | undefined {
  const uniqueEl = childLocal(el, 'uniqueId') ?? childLocal(el, 'uniqueID') ?? firstChild(el, NS.c16, 'uniqueId');
  const uniqueId = parseChartUniqueId(uniqueEl);
  if (uniqueId === undefined) return undefined;
  const spPr = childLocal(el, 'spPr') ?? firstChild(el, NS.a, 'spPr') ?? firstChild(el, NS.c, 'spPr');
  const explosion = parseUnsignedInt(childLocal(el, 'explosion') ?? firstChild(el, NS.c, 'explosion') ?? firstChild(el, NS.c16, 'explosion'));
  const invertIfNegative = parseChartBoolean(
    childLocal(el, 'invertIfNegative') ?? firstChild(el, NS.c, 'invertIfNegative') ?? firstChild(el, NS.c16, 'invertIfNegative'),
  );
  const bubble3D = parseChartBoolean(childLocal(el, 'bubble3D') ?? firstChild(el, NS.c, 'bubble3D') ?? firstChild(el, NS.c16, 'bubble3D'));
  const marker = childLocal(el, 'marker') ?? firstChild(el, NS.c, 'marker') ?? firstChild(el, NS.c16, 'marker');
  const dLbl = childLocal(el, 'dLbl') ?? firstChild(el, NS.c, 'dLbl') ?? firstChild(el, NS.c16, 'dLbl');
  const markerSymbol = attrVal(childLocal(marker, 'symbol') ?? firstChild(marker, NS.c, 'symbol'));
  return {
    uniqueId,
    ...(spPr !== undefined ? { spPr } : {}),
    ...(explosion !== undefined ? { explosion } : {}),
    ...(invertIfNegative !== undefined ? { invertIfNegative } : {}),
    ...(bubble3D !== undefined ? { bubble3D } : {}),
    ...(marker !== undefined ? { marker } : {}),
    ...(markerSymbol !== undefined ? { markerSymbol } : {}),
    ...(dLbl !== undefined ? { dLbl } : {}),
  };
}

function parsePtValues(el: XmlElement, asNumber: true): number[];
function parsePtValues(el: XmlElement, asNumber: false): string[];
function parsePtValues(el: XmlElement, asNumber: boolean): number[] | string[] {
  const pts = childrenLocal(el, 'pt').concat(childElements(el, NS.c, 'pt')).concat(childElements(el, NS.c16, 'pt'));
  const seen = new Set<XmlElement>();
  const unique: XmlElement[] = [];
  for (const pt of pts) {
    if (seen.has(pt)) continue;
    seen.add(pt);
    unique.push(pt);
  }
  unique.sort((a, b) => {
    const ia = Number(attrVal(a, 'idx') ?? '0');
    const ib = Number(attrVal(b, 'idx') ?? '0');
    return ia - ib;
  });
  if (asNumber) {
    return unique.map((pt) => {
      const raw = attrVal(pt, 'v') ?? (childLocal(pt, 'v') === undefined ? textContent(pt).trim() : textContent(childLocal(pt, 'v')!));
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    });
  }
  return unique.map((pt) => {
    const nested = childLocal(pt, 'v');
    return (attrVal(pt, 'v') ?? (nested === undefined ? textContent(pt) : textContent(nested))).trim();
  });
}

function parseDatalist(el: XmlElement): Chart16Datalist {
  const numDims: Chart16NumDim[] = [];
  const strDims: Chart16StrDim[] = [];
  walk(el, (node) => {
    if (node.ns !== NS.c16 && node.ns !== NS.c) return;
    if (localEq(node, 'numDim')) {
      const type = attrVal(node, 'type');
      numDims.push({ ...(type !== undefined ? { type } : {}), values: parsePtValues(node, true) });
    } else if (localEq(node, 'strDim')) {
      const type = attrVal(node, 'type');
      strDims.push({ ...(type !== undefined ? { type } : {}), values: parsePtValues(node, false) });
    }
  });
  return { numDims, strDims };
}

function parseDataPointMap(root: XmlElement): Map<number, string> {
  const out = new Map<number, string>();
  const maps = collectByNs(root, NS.c16, 'datapointuniqueidmap');
  for (const mapEl of maps) {
    for (const entry of childrenLocal(mapEl, 'ptentry')) {
      const idxEl = childLocal(entry, 'ptidx');
      const idEl = childLocal(entry, 'uniqueID') ?? childLocal(entry, 'uniqueId');
      const idx = parseUnsignedInt(idxEl) ?? Number.parseInt(textContent(idxEl ?? entry).trim(), 10);
      const id = parseChartUniqueId(idEl);
      if (Number.isInteger(idx) && idx >= 0 && id !== undefined) out.set(idx, id);
    }
  }
  return out;
}

/** Series/chart `c16:uniqueId`, skipping GUIDs nested in exceptions or the ptidx map. */
function firstSeriesUniqueId(root: XmlElement): XmlElement | undefined {
  let found: XmlElement | undefined;
  const go = (el: XmlElement): void => {
    if (found !== undefined) return;
    if (el.ns === NS.c16 && (localEq(el, 'uniqueId') || localEq(el, 'uniqueID')) && el !== root) {
      found = el;
      return;
    }
    if (localEq(el, 'categoryFilterException') || localEq(el, 'ptentry') || localEq(el, 'datapointuniqueidmap')) return;
    for (const c of el.children) {
      if (c.type === 'element') go(c);
    }
  };
  go(root);
  return found;
}

function parseFormatCode2(root: XmlElement): string | undefined {
  const els = collectByNs(root, NS.c16r2, 'formatCode2').concat(collectByNs(root, NS.c16r2, 'formatcode2'));
  for (const el of els) {
    const text = textContent(el).trim() || (attrVal(el) ?? '');
    if (text !== '') return text;
  }
  let attr: string | undefined;
  walk(root, (el) => {
    if (attr !== undefined) return;
    const v = getAttr(el, NS.c16r2, 'formatCode2') ?? getAttr(el, NS.c16r2, 'formatcode2');
    if (v !== undefined && v.trim() !== '') attr = v.trim();
  });
  return attr;
}

/**
 * Parses `c16` / `c16ac` / `c16r2` / `c16r3` children of a `c:chartSpace`, series, or `c:extLst` holder.
 */
export function parseChart16Extensions(chartSpaceOrSeriesEl: XmlElement): Chart16Extensions {
  const exceptionEls = collectByNs(chartSpaceOrSeriesEl, NS.c16, 'categoryFilterException');
  const categoryFilterExceptions: Chart16CategoryFilterException[] = [];
  for (const el of exceptionEls) {
    const parsed = parseException(el);
    if (parsed !== undefined) categoryFilterExceptions.push(parsed);
  }

  const uniqueId = parseChartUniqueId(firstSeriesUniqueId(chartSpaceOrSeriesEl));

  const pivotEl = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'pivotOptions16');
  const showEl =
    pivotEl === undefined ? undefined : (childLocal(pivotEl, 'showExpandCollapseFieldButtons') ?? firstChild(pivotEl, NS.c16, 'showExpandCollapseFieldButtons'));
  const pivotOptions16 =
    pivotEl === undefined
      ? undefined
      : { showExpandCollapseFieldButtons: parseBooleanFalse(showEl) };

  const datalistEl = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'datalist');
  const datalist = datalistEl === undefined ? undefined : parseDatalist(datalistEl);

  const literalEl = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'literalDataChart');
  const literalRaw = attrVal(literalEl);
  const literalDataChart =
    literalEl === undefined
      ? undefined
      : literalRaw === undefined
        ? true
        : literalRaw.trim() === '1' || literalRaw.trim().toLowerCase() === 'true';
  const filteredNum = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'numFilteredLiteralCache');
  const filteredStr = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'strFilteredLiteralCache');
  const filteredMulti = firstByNs(chartSpaceOrSeriesEl, NS.c16, 'multiLvlStrFilteredLiteralCache');
  const filteredNumCacheEl = filteredNum === undefined ? undefined : (firstChild(filteredNum, NS.c, 'numCache') ?? childLocal(filteredNum, 'numCache') ?? filteredNum);
  const filteredStrCacheEl = filteredStr === undefined ? undefined : (firstChild(filteredStr, NS.c, 'strCache') ?? childLocal(filteredStr, 'strCache') ?? filteredStr);
  const filteredMultiCacheEl =
    filteredMulti === undefined
      ? undefined
      : (firstChild(filteredMulti, NS.c, 'multiLvlStrCache') ?? childLocal(filteredMulti, 'multiLvlStrCache') ?? filteredMulti);

  const multiLvlStrLit = firstByNs(chartSpaceOrSeriesEl, NS.c16ac, 'multiLvlStrLit');
  const formatCode2 = parseFormatCode2(chartSpaceOrSeriesEl);

  const displayEl = firstByNs(chartSpaceOrSeriesEl, NS.c16r3, 'dataDisplayOptions16');
  const dispEl =
    displayEl === undefined ? undefined : (childLocal(displayEl, 'dispNaAsBlank') ?? firstChild(displayEl, NS.c16r3, 'dispNaAsBlank'));
  const dataDisplayOptions16 =
    displayEl === undefined ? undefined : { dispNaAsBlank: parseBooleanFalse(dispEl) };

  let hasPivotSource = false;
  let dropZonesVisible: boolean | undefined;
  walk(chartSpaceOrSeriesEl, (el) => {
    if (el.ns === NS.c && localEq(el, 'pivotSource')) hasPivotSource = true;
    if (localEq(el, 'dropZonesVisible')) {
      const parsed = parseChartBoolean(el);
      if (parsed !== undefined) dropZonesVisible = parsed;
    }
  });

  return {
    categoryFilterExceptions,
    ...(uniqueId !== undefined ? { uniqueId } : {}),
    ...(pivotOptions16 !== undefined ? { pivotOptions16 } : {}),
    ...(datalist !== undefined ? { datalist } : {}),
    ...(literalDataChart !== undefined ? { literalDataChart } : {}),
    ...(filteredNumCacheEl !== undefined ? { filteredNumCache: filteredNumCacheEl } : {}),
    ...(filteredStrCacheEl !== undefined ? { filteredStrCache: filteredStrCacheEl } : {}),
    ...(filteredMultiCacheEl !== undefined ? { filteredMultiLvlStrCache: filteredMultiCacheEl } : {}),
    ...(multiLvlStrLit !== undefined ? { multiLvlStrLit } : {}),
    ...(formatCode2 !== undefined ? { formatCode2 } : {}),
    ...(dataDisplayOptions16 !== undefined ? { dataDisplayOptions16 } : {}),
    dataPointUniqueIdMap: parseDataPointMap(chartSpaceOrSeriesEl),
    hasPivotSource,
    ...(dropZonesVisible !== undefined ? { dropZonesVisible } : {}),
  };
}

/**
 * Pivot expand/collapse field buttons show only for a PivotChart (`c:pivotSource` present) whose
 * drop zones are visible and whose `pivotOptions16` flag is true.
 */
export function pivotExpandCollapseButtonsVisible(ext: Chart16Extensions): boolean {
  return (
    ext.hasPivotSource &&
    ext.dropZonesVisible === true &&
    ext.pivotOptions16?.showExpandCollapseFieldButtons === true
  );
}

/** First `c:lvl` of a `CT_MultiLvlStrData` cache (`c16ac:multiLvlStrLit` or `c:multiLvlStrCache`). */
export function multiLvlStrLitInnermostLevel(lit: XmlElement | undefined): XmlElement | undefined {
  if (lit === undefined) return undefined;
  return firstChild(lit, NS.c, 'lvl') ?? childLocal(lit, 'lvl');
}

/** `#N/A` error tokens that `dispNaAsBlank` treats as empty cells. */
export function isChartNaError(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const t = raw.trim().toUpperCase();
  return t === '#N/A' || t === '#NA' || t === 'N/A';
}

/** Looks up the data-point index for an exception GUID via the series unique-id map. */
export function indexForUniqueId(map: ReadonlyMap<number, string>, uniqueId: string): number | undefined {
  for (const [idx, id] of map) {
    if (id === uniqueId) return idx;
  }
  return undefined;
}
