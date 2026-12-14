/**
 * Connector, line-stroke, dash and arrowhead helpers shared by the PPTX (`p:cxnSp`, `a:ln`) and
 * ODP (`draw:connector`, `style:graphic-properties`) parsers. Pure functions only.
 */
import type { ArrowMarkerKind, ConnectorRouteKind, StrokeLineCap } from '../../ir/types.js';

/** Default DrawingML line width when `a:ln/@w` is omitted: 0.75pt (9525 EMU). */
export const DEFAULT_LINE_WIDTH_EMU = 9525;
/** Upper bound for a DrawingML line width: 1584pt (20116800 EMU). */
export const MAX_LINE_WIDTH_EMU = 20116800;

/**
 * Clamps a DrawingML line width to `[0, MAX_LINE_WIDTH_EMU]`. Omitted or non-finite widths take the default.
 */
export function resolveLineWidthEmu(widthEmu: number | null | undefined): number {
  if (widthEmu === null || widthEmu === undefined || !Number.isFinite(widthEmu)) return DEFAULT_LINE_WIDTH_EMU;
  return Math.max(0, Math.min(widthEmu, MAX_LINE_WIDTH_EMU));
}

/** `a:ln/@cap` → SVG `stroke-linecap`. Unknown values return `null`. */
export function ooxmlCapToSvg(cap: string): StrokeLineCap | null {
  switch (cap) {
    case 'flat':
      return 'butt';
    case 'rnd':
      return 'round';
    case 'sq':
      return 'square';
    default:
      return null;
  }
}

/** SVG `stroke-linecap` → `a:ln/@cap`. Unknown values return `null`. */
export function svgCapToOoxml(cap: string): 'flat' | 'rnd' | 'sq' | null {
  switch (cap) {
    case 'butt':
      return 'flat';
    case 'round':
      return 'rnd';
    case 'square':
      return 'sq';
    default:
      return null;
  }
}

/** DrawingML connector preset → ODF `draw:type`. Unknown presets return `null`. */
export function ooxmlConnectorToOdf(preset: string): 'line' | 'standard' | 'curve' | 'lines' | null {
  switch (preset) {
    case 'straightConnector1':
      return 'line';
    case 'bentConnector3':
      return 'standard';
    case 'curvedConnector3':
      return 'curve';
    case 'line':
      return 'lines';
    default:
      return null;
  }
}

/** ODF `draw:type` → DrawingML connector preset. Unknown types return `null`. */
export function odfConnectorToOoxml(type: string): string | null {
  switch (type) {
    case 'line':
      return 'straightConnector1';
    case 'standard':
      return 'bentConnector3';
    case 'curve':
      return 'curvedConnector3';
    case 'lines':
      return 'line';
    default:
      return null;
  }
}

/** Connector preset → IR routing kind (`ConnectorRouteKind`). Unknown presets return `null`. */
export function ooxmlConnectorToRoute(preset: string): ConnectorRouteKind | null {
  if (preset === 'straightConnector1') return 'straight';
  if (preset === 'line') return 'lines';
  if (preset.startsWith('bentConnector')) return 'bent';
  if (preset.startsWith('curvedConnector')) return 'curved';
  return null;
}

/** ODF `draw:type` → IR routing kind (`ConnectorRouteKind`). Unknown types return `null`. */
export function odfConnectorToRoute(type: string): ConnectorRouteKind | null {
  switch (type) {
    case 'line':
      return 'straight';
    case 'standard':
      return 'bent';
    case 'curve':
      return 'curved';
    case 'lines':
      return 'lines';
    default:
      return null;
  }
}

const ARROW_KINDS: ReadonlySet<string> = new Set(['triangle', 'stealth', 'diamond', 'oval', 'arrow']);

/** True for arrowhead types that draw a visible marker (`none`, null and unknown values draw nothing). */
export function hasArrowMarker(arrowType: string | null | undefined): boolean {
  return arrowType !== null && arrowType !== undefined && ARROW_KINDS.has(arrowType);
}

/** Normalizes an `a:headEnd/@type` or `a:tailEnd/@type` value to an IR arrow kind (`none` when not drawable). */
export function normalizeArrowMarker(arrowType: string | null | undefined): ArrowMarkerKind {
  return hasArrowMarker(arrowType) ? (arrowType as ArrowMarkerKind) : 'none';
}

/**
 * Maps an ODF marker name (`draw:marker-start` / `draw:marker-end`, e.g. `Triangle`, `Arrow`) to an IR
 * arrow kind by its recognisable shape keyword. Names with no recognisable shape return `none`.
 */
export function odfMarkerToArrowKind(name: string | null | undefined): ArrowMarkerKind {
  if (name === null || name === undefined) return 'none';
  const n = name.toLowerCase();
  if (n.includes('stealth')) return 'stealth';
  if (n.includes('triangle')) return 'triangle';
  if (n.includes('diamond')) return 'diamond';
  if (n.includes('circle') || n.includes('oval') || n.includes('dot')) return 'oval';
  if (n.includes('arrow')) return 'arrow';
  return 'none';
}

/**
 * True when every bound endpoint exists. A `null`/`undefined` endpoint is unbound and therefore valid;
 * a numeric endpoint must appear in `shapeIds`.
 */
export function connectorEndpointsValid(
  shapeIds: readonly number[],
  startId: number | null | undefined,
  endId: number | null | undefined,
): boolean {
  const known = (id: number | null | undefined): boolean => id === null || id === undefined || shapeIds.includes(id);
  return known(startId) && known(endId);
}

/**
 * SVG `stroke-dasharray` (in pt) for a DrawingML `a:prstDash/@val` preset at the given stroke width.
 * Returns `undefined` for `solid` and unknown presets.
 */
export function prstDashToArray(prst: string | null | undefined, widthPt: number): string | undefined {
  const units = PRST_DASH_UNITS.get(prst ?? '');
  if (units === undefined) return undefined;
  const w = Number.isFinite(widthPt) && widthPt > 0 ? widthPt : 0.75;
  return units.map((u) => Number((u * w).toFixed(3))).join(' ');
}

/** Dash pattern lengths in multiples of the line width, per ECMA-376 `ST_PresetLineDashVal`. */
const PRST_DASH_UNITS: ReadonlyMap<string, readonly number[]> = new Map([
  ['dash', [4, 3]],
  ['dot', [1, 3]],
  ['lgDash', [8, 3]],
  ['dashDot', [4, 3, 1, 3]],
  ['lgDashDot', [8, 3, 1, 3]],
  ['lgDashDotDot', [8, 3, 1, 3, 1, 3]],
  ['sysDash', [3, 1]],
  ['sysDot', [1, 1]],
  ['sysDashDot', [3, 1, 1, 1]],
  ['sysDashDotDot', [3, 1, 1, 1, 1, 1]],
]);
