/**
 * MS-ODRAWXML modern DrawingML extensions shared by the DOCX and PPTX parsers:
 *
 * - `asvg:svgBlip` (§2.26) — SVG picture with a parent raster fallback;
 * - `am3d:model3d` (§2.31) + `a3danim`/`aanim` animation (§2.36, §2.37) — 3D models;
 * - `lineSketchStyleProps` (§2.38) — deterministic hand-drawn ("sketchy") shape outlines.
 *
 * Everything here is a pure function over parsed {@link XmlElement} trees (or SVG path strings) so it can be unit tested
 * without a package. Untrusted values are validated and rejected (`undefined`) rather than coerced.
 */
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, type XmlElement } from '../../xml/parser.js';

/** The five `schemas.microsoft.com` namespaces that carry modern vector / 3D / animation / sketchy payloads. */
export const DML_MODERN_EXT_NAMESPACES = {
  /** `office/drawing/2016/SVG/main` (commonly `asvg`). */
  svg: NS.asvg,
  /** `office/drawing/2017/model3d` (`am3d`). */
  model3d: NS.am3d,
  /** `office/drawing/2018/animation/model3d` (`a3danim`). */
  animationModel3d: NS.a3danim,
  /** `office/drawing/2018/animation` (`aanim`). */
  animation: NS.aanim,
  /** `office/drawing/2018/sketchyshapes`. */
  sketchyShapes: NS.asketch,
} as const;

const MODERN_EXT_URIS: ReadonlySet<string> = new Set(Object.values(DML_MODERN_EXT_NAMESPACES));

/** `true` when `uri` is one of the five namespaces in {@link DML_MODERN_EXT_NAMESPACES}. */
export function isModernDmlExtNamespace(uri: string | null | undefined): boolean {
  return uri !== null && uri !== undefined && MODERN_EXT_URIS.has(uri);
}

// ---------------------------------------------------------------------------
// Small shared value helpers
// ---------------------------------------------------------------------------

function parseBool(raw: string | undefined, dflt: boolean): boolean {
  if (raw === undefined) return dflt;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return dflt;
}

/** Strict non-negative integer (`xsd:unsignedInt` / `unsignedLong`); anything else is `undefined`. */
function parseUnsigned(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Strict signed integer (`xsd:long` / `a:ST_Coordinate`). */
function parseSigned(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^-?\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

// ---------------------------------------------------------------------------
// asvg:svgBlip
// ---------------------------------------------------------------------------

/** A relationship reference carried by an `a:AG_Blob` attribute group (`@r:embed` or `@r:link`). */
export interface BlipRelRef {
  readonly relId: string;
  /** `true` for `@r:link` (external file outside the package), `false` for `@r:embed`. */
  readonly isExternal: boolean;
}

/** The SVG reference of an `a:blip`, plus the parent raster blip used as fallback (MS-ODRAWXML §2.26.3.1). */
export interface SvgBlipRef extends BlipRelRef {
  readonly isSvg: true;
  /** Parent `a:blip/@r:embed` (or `@r:link`) PNG snapshot for viewers that cannot decode SVG. */
  readonly fallbackRelId?: string;
  readonly fallbackIsExternal?: boolean;
}

/** `@r:embed` (preferred) or `@r:link` of an element holding `a:AG_Blob`. */
export function readBlobRef(el: XmlElement | undefined): BlipRelRef | undefined {
  const embed = getAttr(el, NS.r, 'embed');
  if (embed !== undefined && embed !== '') return { relId: embed, isExternal: false };
  const link = getAttr(el, NS.r, 'link');
  if (link !== undefined && link !== '') return { relId: link, isExternal: true };
  return undefined;
}

/**
 * Resolves `a:blip/a:extLst/a:ext/asvg:svgBlip`. Returns `undefined` when the blip carries no usable SVG reference;
 * otherwise the SVG relationship together with the parent raster fallback. Callers try the SVG first and fall back to
 * `fallbackRelId` when the SVG part is missing, undecodable or an unreachable `r:link`.
 */
export function resolveSvgBlipRef(blipEl: XmlElement | undefined): SvgBlipRef | undefined {
  if (blipEl === undefined) return undefined;
  const extLst = firstChild(blipEl, NS.a, 'extLst');
  if (extLst === undefined) return undefined;
  for (const ext of childElements(extLst, NS.a, 'ext')) {
    const svg = readBlobRef(firstChild(ext, NS.asvg, 'svgBlip'));
    if (svg === undefined) continue;
    const raster = readBlobRef(blipEl);
    return {
      ...svg,
      isSvg: true,
      ...(raster !== undefined ? { fallbackRelId: raster.relId, fallbackIsExternal: raster.isExternal } : {}),
    };
  }
  return undefined;
}

/** Relationship candidates for a blip in render-preference order: SVG first (when present), then the raster. */
export function blipRefCandidates(blipEl: XmlElement | undefined): readonly (BlipRelRef & { readonly isSvg: boolean })[] {
  if (blipEl === undefined) return [];
  const out: (BlipRelRef & { readonly isSvg: boolean })[] = [];
  const svg = resolveSvgBlipRef(blipEl);
  if (svg !== undefined) out.push({ relId: svg.relId, isExternal: svg.isExternal, isSvg: true });
  const raster = readBlobRef(blipEl);
  if (raster !== undefined) out.push({ ...raster, isSvg: false });
  return out;
}

/** `true` when the bytes look like an SVG document (UTF-8 text containing an `<svg` root). */
export function looksLikeSvg(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
  return /<svg[\s>]/i.test(head);
}

// ---------------------------------------------------------------------------
// CT_PositiveRatio, ST_UniversalTimeOffset
// ---------------------------------------------------------------------------

/**
 * `CT_PositiveRatio` (`@n` unsignedLong ≥ 0, `@d` unsignedLong > 0) evaluated as `n / d`. Missing / malformed / negative
 * numerators and zero or negative denominators return `undefined` (guards untrusted divisions).
 */
export function parsePositiveRatio(el: XmlElement | undefined): number | undefined {
  if (el === undefined) return undefined;
  const n = parseUnsigned(getAttr(el, null, 'n'));
  const d = parseUnsigned(getAttr(el, null, 'd'));
  if (n === undefined || d === undefined || d <= 0) return undefined;
  const v = n / d;
  return Number.isFinite(v) ? v : undefined;
}

const TIME_UNIT_MS: Readonly<Record<string, number>> = {
  h: 3_600_000,
  min: 60_000,
  s: 1000,
  ms: 1,
  µs: 0.001,
  μs: 0.001, // Greek small letter mu spelling
  ns: 0.000_001,
};

/**
 * `ST_UniversalTimeOffset`: `digits[.fraction][h|min|s|ms|µs|ns]`; the unit defaults to milliseconds. Returns the offset
 * in milliseconds, or `undefined` for anything outside the grammar (signs, exponents, unknown units, empty).
 */
export function parseUniversalTimeOffsetMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = /^(\d+(?:\.\d+)?)(h|min|ms|µs|μs|ns|s)?$/.exec(raw.trim());
  if (m === null) return undefined;
  const value = Number(m[1]);
  const factor = m[2] === undefined ? 1 : TIME_UNIT_MS[m[2]];
  if (factor === undefined) return undefined;
  const ms = value * factor;
  return Number.isFinite(ms) ? ms : undefined;
}

// ---------------------------------------------------------------------------
// am3d:model3d
// ---------------------------------------------------------------------------

/** Execution order of the model transform (MS-ODRAWXML §2.31.3.6): shift pivot, scale, rotate, shift origin. */
export const MODEL3D_TRANSFORM_PIPELINE = ['preTrans', 'scale', 'rot', 'postTrans'] as const;
export type Model3DTransformStep = (typeof MODEL3D_TRANSFORM_PIPELINE)[number];

export interface Point3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
export interface Vector3D {
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

export type Model3DProjection =
  | { readonly kind: 'orthographic'; /** 1 model unit relative to viewport height (`n / d`). */ readonly sz?: number }
  | { readonly kind: 'perspective'; /** Vertical field of view in degrees, strictly inside (0, 180). */ readonly fovDeg: number };

export interface Model3DCamera {
  readonly pos?: Point3D;
  readonly up?: Vector3D;
  readonly lookAt?: Point3D;
  /** `undefined` when neither projection is present or `perspective/@fov` is outside (0, 180) degrees. */
  readonly projection?: Model3DProjection;
}

export interface Model3DTransform {
  /** `meterPerModelUnit` as `n / d` (model units → meters). */
  readonly meterPerModelUnit?: number;
  readonly preTrans: Vector3D;
  readonly scale: { readonly sx: number; readonly sy: number; readonly sz: number };
  /** Euler angles in degrees (`@ax`/`@ay`/`@az` in 1/60000 deg; default 0). */
  readonly rotDeg: { readonly ax: number; readonly ay: number; readonly az: number };
  readonly postTrans: Vector3D;
  /** Always {@link MODEL3D_TRANSFORM_PIPELINE}: apply `preTrans → scale → rot → postTrans` in exactly this order. */
  readonly pipeline: readonly Model3DTransformStep[];
}

export type Model3DViewport =
  | {
      /** Default mode: frame fits the rotated model; viewport centered at `lookAt`. */
      readonly mode: 'object';
      /** `@viewportSz` (EMU); `undefined` when the required attribute is missing or invalid. */
      readonly viewportSzEmu?: number;
    }
  | { readonly mode: 'window' };

export interface DmlColorRef {
  /** Local name of the color element (`srgbClr`, `schemeClr`, …). */
  readonly model: string;
  readonly val?: string;
}

export interface Model3DRaster {
  readonly rName: string;
  readonly rVer: string;
  readonly blip?: BlipRelRef;
}

export interface AmbientLight {
  readonly kind: 'ambient';
  readonly enabled: boolean;
  readonly color?: DmlColorRef;
  /** Lux, `n / d`. */
  readonly illuminance?: number;
}

export interface DirectionalLight {
  readonly kind: 'directional';
  readonly enabled: boolean;
  readonly color?: DmlColorRef;
  readonly illuminance?: number;
  /** `@angularRad` in 1/60000 deg, `[0, 5400000]`; `undefined` when missing/out of range. 0 → sharp shadows. */
  readonly angularRad?: number;
  readonly angularDeg?: number;
  /** `pos` is UI/visual placement only and MUST NOT drive shading; the ray direction derives from `lookAt`. */
  readonly uiPos?: Point3D;
  readonly lookAt?: Point3D;
}

export interface PointLight {
  readonly kind: 'point';
  readonly enabled: boolean;
  readonly color?: DmlColorRef;
  /** Candela, `n / d`. */
  readonly intensity?: number;
  /** `@rad` in EMU. */
  readonly radEmu?: number;
  readonly pos?: Point3D;
}

export interface SpotLight {
  readonly kind: 'spot';
  readonly enabled: boolean;
  readonly color?: DmlColorRef;
  readonly intensity?: number;
  readonly radEmu?: number;
  /** `@spotAng` cone angle (degrees); strictly inside (0, 180). */
  readonly spotAngDeg?: number;
  readonly pos?: Point3D;
  readonly lookAt?: Point3D;
}

export interface UnknownLight {
  readonly kind: 'unknown';
}

export type Model3DLight = DirectionalLight | PointLight | SpotLight | UnknownLight;

export interface AnimationProperties {
  /** One pass duration in ms (required `@length`); `undefined` when missing/invalid. */
  readonly lengthMs?: number;
  /** `@count`: unsigned count, `'indefinite'`, default 1. `0` suppresses the animation. */
  readonly count: number | 'indefinite';
  readonly auto: boolean;
  readonly offsetMs: number;
  readonly name: string;
  readonly stMs: number;
  readonly endMs: number;
  /** `true` when `@st` specifies a later point than `@end`: the sub-range plays backwards. */
  readonly reversed: boolean;
  /** `true` when `count === 0` (animation suppressed; render statically). */
  readonly isStatic: boolean;
}

export interface EmbeddedAnimation {
  /** 0-based index of the animation embedded in the 3D asset. */
  readonly animId: number;
  readonly animPr?: AnimationProperties;
}

export interface PosterFrame {
  readonly animId: number;
  /** `@frame` in 1/1000 percent (0 … 100000), default 0. */
  readonly frame: number;
  /** `frame / 1000` percent. */
  readonly percent: number;
}

export interface Model3D {
  readonly blob?: BlipRelRef;
  readonly spPr?: XmlElement;
  readonly camera?: Model3DCamera;
  readonly trans?: Model3DTransform;
  readonly viewport: Model3DViewport;
  /** `attrSrcUrl/@r:id` (attribution source URL content part). */
  readonly attrSrcUrlRelId?: string;
  readonly raster?: Model3DRaster;
  readonly ambientLight?: AmbientLight;
  readonly lights: readonly Model3DLight[];
  readonly embedAnims: readonly EmbeddedAnimation[];
  readonly posterFrame?: PosterFrame;
}

function parsePoint3D(el: XmlElement | undefined): Point3D | undefined {
  if (el === undefined) return undefined;
  const x = parseSigned(getAttr(el, null, 'x'));
  const y = parseSigned(getAttr(el, null, 'y'));
  const z = parseSigned(getAttr(el, null, 'z'));
  if (x === undefined || y === undefined || z === undefined) return undefined;
  return { x, y, z };
}

function parseVector3D(el: XmlElement | undefined): Vector3D | undefined {
  if (el === undefined) return undefined;
  const dx = parseSigned(getAttr(el, null, 'dx'));
  const dy = parseSigned(getAttr(el, null, 'dy'));
  const dz = parseSigned(getAttr(el, null, 'dz'));
  if (dx === undefined || dy === undefined || dz === undefined) return undefined;
  return { dx, dy, dz };
}

/** `a:CT_Ratio` (`@n` / `@d`, signed, `d != 0`). */
function parseRatio(el: XmlElement | undefined): number | undefined {
  if (el === undefined) return undefined;
  const n = parseSigned(getAttr(el, null, 'n'));
  const d = parseSigned(getAttr(el, null, 'd'));
  if (n === undefined || d === undefined || d === 0) return undefined;
  return n / d;
}

/** `a:ST_FOVAngle` (1/60000 deg) → degrees, strictly inside (0, 180). */
function parseFovDeg(raw: string | undefined): number | undefined {
  const v = parseSigned(raw);
  if (v === undefined || v <= 0 || v >= 180 * 60_000) return undefined;
  return v / 60_000;
}

function parseColorRef(el: XmlElement | undefined): DmlColorRef | undefined {
  const color = el === undefined ? undefined : childElements(el)[0];
  if (color === undefined) return undefined;
  const val = getAttr(color, null, 'val');
  return { model: color.localName, ...(val !== undefined ? { val } : {}) };
}

function parseCamera(el: XmlElement | undefined): Model3DCamera | undefined {
  if (el === undefined) return undefined;
  const pos = parsePoint3D(firstChild(el, NS.am3d, 'pos') ?? firstChild(el, NS.a, 'pos'));
  const up = parseVector3D(firstChild(el, NS.am3d, 'up') ?? firstChild(el, NS.a, 'up'));
  const lookAt = parsePoint3D(firstChild(el, NS.am3d, 'lookAt') ?? firstChild(el, NS.a, 'lookAt'));
  const ortho = firstChild(el, NS.am3d, 'orthographic');
  const persp = firstChild(el, NS.am3d, 'perspective');
  let projection: Model3DProjection | undefined;
  if (ortho !== undefined) {
    const sz = parsePositiveRatio(firstChild(ortho, NS.am3d, 'sz'));
    projection = { kind: 'orthographic', ...(sz !== undefined ? { sz } : {}) };
  } else if (persp !== undefined) {
    const fovDeg = parseFovDeg(getAttr(persp, null, 'fov'));
    if (fovDeg !== undefined) projection = { kind: 'perspective', fovDeg };
  }
  return {
    ...(pos !== undefined ? { pos } : {}),
    ...(up !== undefined ? { up } : {}),
    ...(lookAt !== undefined ? { lookAt } : {}),
    ...(projection !== undefined ? { projection } : {}),
  };
}

function parseTransform(el: XmlElement | undefined): Model3DTransform | undefined {
  if (el === undefined) return undefined;
  const meterPerModelUnit = parsePositiveRatio(firstChild(el, NS.am3d, 'meterPerModelUnit'));
  const scaleEl = firstChild(el, NS.am3d, 'scale');
  const rotEl = firstChild(el, NS.am3d, 'rot');
  const angle = (name: string): number => (parseSigned(getAttr(rotEl, null, name)) ?? 0) / 60_000;
  const zero: Vector3D = { dx: 0, dy: 0, dz: 0 };
  return {
    ...(meterPerModelUnit !== undefined ? { meterPerModelUnit } : {}),
    preTrans: parseVector3D(firstChild(el, NS.am3d, 'preTrans')) ?? zero,
    scale: {
      sx: parseRatio(firstChild(scaleEl, NS.am3d, 'sx')) ?? 1,
      sy: parseRatio(firstChild(scaleEl, NS.am3d, 'sy')) ?? 1,
      sz: parseRatio(firstChild(scaleEl, NS.am3d, 'sz')) ?? 1,
    },
    rotDeg: { ax: angle('ax'), ay: angle('ay'), az: angle('az') },
    postTrans: parseVector3D(firstChild(el, NS.am3d, 'postTrans')) ?? zero,
    pipeline: MODEL3D_TRANSFORM_PIPELINE,
  };
}

function parseViewport(el: XmlElement): Model3DViewport {
  const obj = firstChild(el, NS.am3d, 'objViewport');
  const win = firstChild(el, NS.am3d, 'winViewport');
  if (obj === undefined && win !== undefined) return { mode: 'window' };
  const sz = parseUnsigned(getAttr(obj, null, 'viewportSz'));
  return { mode: 'object', ...(sz !== undefined ? { viewportSzEmu: sz } : {}) };
}

function parseRaster(el: XmlElement | undefined): Model3DRaster | undefined {
  if (el === undefined) return undefined;
  const blip = readBlobRef(firstChild(el, NS.a, 'blip'));
  return {
    rName: getAttr(el, null, 'rName') ?? '',
    rVer: getAttr(el, null, 'rVer') ?? '',
    ...(blip !== undefined ? { blip } : {}),
  };
}

function parseLight(el: XmlElement): Model3DLight | undefined {
  const enabled = parseBool(getAttr(el, null, 'enabled'), true);
  const color = parseColorRef(firstChild(el, NS.am3d, 'clr'));
  const pos = parsePoint3D(firstChild(el, NS.am3d, 'pos'));
  const lookAt = parsePoint3D(firstChild(el, NS.am3d, 'lookAt'));
  switch (el.localName) {
    case 'dirLight': {
      const rawRad = parseUnsigned(getAttr(el, null, 'angularRad'));
      const angularRad = rawRad !== undefined && rawRad <= 5_400_000 ? rawRad : undefined;
      const illuminance = parsePositiveRatio(firstChild(el, NS.am3d, 'illuminance'));
      return {
        kind: 'directional',
        enabled,
        ...(color !== undefined ? { color } : {}),
        ...(illuminance !== undefined ? { illuminance } : {}),
        ...(angularRad !== undefined ? { angularRad, angularDeg: angularRad / 60_000 } : {}),
        ...(pos !== undefined ? { uiPos: pos } : {}),
        ...(lookAt !== undefined ? { lookAt } : {}),
      };
    }
    case 'ptLight': {
      const intensity = parsePositiveRatio(firstChild(el, NS.am3d, 'intensity'));
      const radEmu = parseUnsigned(getAttr(el, null, 'rad'));
      return {
        kind: 'point',
        enabled,
        ...(color !== undefined ? { color } : {}),
        ...(intensity !== undefined ? { intensity } : {}),
        ...(radEmu !== undefined ? { radEmu } : {}),
        ...(pos !== undefined ? { pos } : {}),
      };
    }
    case 'spotLight': {
      const intensity = parsePositiveRatio(firstChild(el, NS.am3d, 'intensity'));
      const radEmu = parseUnsigned(getAttr(el, null, 'rad'));
      const spotAngDeg = parseFovDeg(getAttr(el, null, 'spotAng'));
      return {
        kind: 'spot',
        enabled,
        ...(color !== undefined ? { color } : {}),
        ...(intensity !== undefined ? { intensity } : {}),
        ...(radEmu !== undefined ? { radEmu } : {}),
        ...(spotAngDeg !== undefined ? { spotAngDeg } : {}),
        ...(pos !== undefined ? { pos } : {}),
        ...(lookAt !== undefined ? { lookAt } : {}),
      };
    }
    case 'unkLight':
      return { kind: 'unknown' };
    default:
      return undefined;
  }
}

/** `aanim:animPr` (`CT_AnimationProperties`). */
export function parseAnimationProperties(el: XmlElement | undefined): AnimationProperties | undefined {
  if (el === undefined) return undefined;
  const lengthMs = parseUniversalTimeOffsetMs(getAttr(el, null, 'length'));
  const rawCount = getAttr(el, null, 'count')?.trim();
  let count: number | 'indefinite' = 1;
  if (rawCount === 'indefinite') count = 'indefinite';
  else if (rawCount !== undefined) count = parseUnsigned(rawCount) ?? 1;
  const stMs = parseUniversalTimeOffsetMs(getAttr(el, null, 'st') ?? '0') ?? 0;
  const endMs = parseUniversalTimeOffsetMs(getAttr(el, null, 'end') ?? '0') ?? 0;
  return {
    ...(lengthMs !== undefined ? { lengthMs } : {}),
    count,
    auto: parseBool(getAttr(el, null, 'auto'), true),
    offsetMs: parseUniversalTimeOffsetMs(getAttr(el, null, 'offset') ?? '0') ?? 0,
    name: getAttr(el, null, 'name') ?? '',
    stMs,
    endMs,
    reversed: stMs > endMs,
    isStatic: count === 0,
  };
}

/** Depth-first collection of descendants (`ns`, `localName`); does not descend into a match. */
function collectDescendants(root: XmlElement, ns: readonly string[], localName: string, out: XmlElement[] = []): XmlElement[] {
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.localName === localName && child.ns !== null && ns.includes(child.ns)) out.push(child);
    else collectDescendants(child, ns, localName, out);
  }
  return out;
}

function parseEmbedAnim(el: XmlElement): EmbeddedAnimation | undefined {
  const animId = parseUnsigned(getAttr(el, null, 'animId'));
  if (animId === undefined) return undefined;
  const animPr = parseAnimationProperties(firstChild(el, NS.aanim, 'animPr') ?? firstChild(el, NS.a3danim, 'animPr'));
  return { animId, ...(animPr !== undefined ? { animPr } : {}) };
}

function parsePosterFrame(el: XmlElement): PosterFrame | undefined {
  const animId = parseUnsigned(getAttr(el, null, 'animId'));
  if (animId === undefined) return undefined;
  const rawFrame = getAttr(el, null, 'frame');
  const parsed = rawFrame === undefined ? 0 : parseUnsigned(rawFrame);
  const frame = parsed !== undefined && parsed <= 100_000 ? parsed : 0;
  return { animId, frame, percent: frame / 1000 };
}

/**
 * Parses an `am3d:model3d` element (`CT_Model3D`, MS-ODRAWXML §2.31.3.3). Embedded animations and the poster frame live in
 * the `a3danim` namespace (usually inside `am3d:extLst`) and are discovered anywhere below the element.
 */
export function parseModel3D(model3dEl: XmlElement): Model3D {
  const spPr = firstChild(model3dEl, NS.am3d, 'spPr') ?? firstChild(model3dEl, NS.a, 'spPr');
  const camera = parseCamera(firstChild(model3dEl, NS.am3d, 'camera'));
  const trans = parseTransform(firstChild(model3dEl, NS.am3d, 'trans'));
  const attrSrc = firstChild(model3dEl, NS.am3d, 'attrSrcUrl');
  const attrSrcUrlRelId = getAttr(attrSrc, NS.r, 'id');
  const raster = parseRaster(firstChild(model3dEl, NS.am3d, 'raster'));
  const ambientEl = firstChild(model3dEl, NS.am3d, 'ambientLight');
  const lights: Model3DLight[] = [];
  for (const child of childElements(model3dEl, NS.am3d)) {
    const light = parseLight(child);
    if (light !== undefined) lights.push(light);
  }
  const animNs = [NS.a3danim, NS.aanim];
  const embedAnims = collectDescendants(model3dEl, animNs, 'embedAnim').flatMap((el) => {
    const parsed = parseEmbedAnim(el);
    return parsed === undefined ? [] : [parsed];
  });
  const posterEl = collectDescendants(model3dEl, animNs, 'posterFrame')[0];
  const posterFrame = posterEl === undefined ? undefined : parsePosterFrame(posterEl);
  const ambientColor = parseColorRef(firstChild(ambientEl, NS.am3d, 'clr'));
  const ambientIlluminance = parsePositiveRatio(firstChild(ambientEl, NS.am3d, 'illuminance'));
  const blob = readBlobRef(model3dEl);
  return {
    ...(blob !== undefined ? { blob } : {}),
    ...(spPr !== undefined ? { spPr } : {}),
    ...(camera !== undefined ? { camera } : {}),
    ...(trans !== undefined ? { trans } : {}),
    viewport: parseViewport(model3dEl),
    ...(attrSrcUrlRelId !== undefined ? { attrSrcUrlRelId } : {}),
    ...(raster !== undefined ? { raster } : {}),
    ...(ambientEl !== undefined
      ? {
          ambientLight: {
            kind: 'ambient' as const,
            enabled: parseBool(getAttr(ambientEl, null, 'enabled'), true),
            ...(ambientColor !== undefined ? { color: ambientColor } : {}),
            ...(ambientIlluminance !== undefined ? { illuminance: ambientIlluminance } : {}),
          },
        }
      : {}),
    lights,
    embedAnims,
    ...(posterFrame !== undefined ? { posterFrame } : {}),
  };
}

/** First `am3d:model3d` at or below `root` (e.g. an `a:graphicData`). */
export function findModel3D(root: XmlElement): XmlElement | undefined {
  return root.ns === NS.am3d && root.localName === 'model3d' ? root : findDescendant(root, NS.am3d, 'model3d');
}

// ---------------------------------------------------------------------------
// lineSketchStyleProps
// ---------------------------------------------------------------------------

export const LINE_SKETCH_TYPES = ['lineSketchNone', 'lineSketchCurved', 'lineSketchFreehand', 'lineSketchScribble'] as const;
export type LineSketchType = (typeof LINE_SKETCH_TYPES)[number];

export interface LineSketchStyleProps {
  /** Original geometry stored inside the extension (`a:prstGeom` or `a:custGeom`). */
  readonly prstGeom?: XmlElement;
  readonly custGeom?: XmlElement;
  /** Sketch kind; omitted or unknown `type` children collapse to `lineSketchNone`. */
  readonly sketchType: LineSketchType;
  /** `ST_LineSketchSeed` (`xsd:unsignedInt`) from the `seed` child or `@sd`; `undefined` when absent. */
  readonly seed?: number;
}

/** `lineSketchStyleProps` (`CT_LineSketchStyleProperties`, MS-ODRAWXML §2.38.3.2). */
export function parseLineSketchStyleProps(el: XmlElement | undefined): LineSketchStyleProps | undefined {
  if (el === undefined) return undefined;
  const prstGeom = firstChild(el, NS.a, 'prstGeom');
  const custGeom = firstChild(el, NS.a, 'custGeom');
  const typeEl = firstChild(el, NS.asketch, 'type');
  let sketchType: LineSketchType = 'lineSketchNone';
  if (typeEl !== undefined) {
    const kind = childElements(typeEl, NS.asketch).find((c) => (LINE_SKETCH_TYPES as readonly string[]).includes(c.localName));
    if (kind !== undefined) sketchType = kind.localName as LineSketchType;
  }
  const seedEl = firstChild(el, NS.asketch, 'seed');
  const seed = parseUnsigned(getAttr(seedEl, null, 'val') ?? (seedEl === undefined ? undefined : seedText(seedEl))) ?? parseUnsigned(getAttr(el, null, 'sd'));
  return {
    ...(prstGeom !== undefined ? { prstGeom } : {}),
    ...(custGeom !== undefined ? { custGeom } : {}),
    sketchType,
    ...(seed !== undefined ? { seed } : {}),
  };
}

function seedText(seedEl: XmlElement): string | undefined {
  let out = '';
  for (const c of seedEl.children) if (c.type === 'text') out += c.text;
  const t = out.trim();
  return t === '' ? undefined : t;
}

/** Locates `lineSketchStyleProps` in an `spPr`'s `a:extLst/a:ext` payloads. */
export function findLineSketchStyleProps(spPr: XmlElement | undefined): LineSketchStyleProps | undefined {
  if (spPr === undefined) return undefined;
  const extLst = firstChild(spPr, NS.a, 'extLst');
  if (extLst === undefined) return undefined;
  for (const ext of childElements(extLst, NS.a, 'ext')) {
    const props = firstChild(ext, NS.asketch, 'lineSketchStyleProps');
    if (props !== undefined) return parseLineSketchStyleProps(props);
  }
  return undefined;
}

// --- deterministic seeded path perturbation --------------------------------

/** mulberry32: tiny deterministic PRNG over a 32-bit seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** FNV-1a of the sketch type, so different types diverge even under the same seed. */
function typeSalt(type: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < type.length; i++) {
    h ^= type.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

type Pt = readonly [number, number];
type Seg =
  | { readonly c: 'M'; readonly p: Pt }
  | { readonly c: 'L'; readonly p: Pt }
  | { readonly c: 'Q'; readonly c1: Pt; readonly p: Pt }
  | { readonly c: 'C'; readonly c1: Pt; readonly c2: Pt; readonly p: Pt }
  | { readonly c: 'A'; readonly rest: readonly [number, number, number, number, number]; readonly p: Pt }
  | { readonly c: 'Z' };

const ARG_COUNT: Readonly<Record<string, number>> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/** Parses SVG path data into absolute `M L Q C A Z` segments; returns `undefined` on any syntax problem. */
function parsePathData(d: string): Seg[] | undefined {
  const TOKEN = /[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
  const tokens = d.match(TOKEN);
  if (tokens === null) return undefined;
  if (d.replace(TOKEN, '').replace(/[\s,]+/g, '') !== '') return undefined;
  const segs: Seg[] = [];
  let i = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCtrl: Pt | undefined;
  let lastCmd = '';
  let cmd = '';
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/[A-Za-z]/.test(tok)) {
      cmd = tok;
      i++;
      if (ARG_COUNT[cmd.toUpperCase()] === undefined) return undefined;
      if (cmd === 'Z' || cmd === 'z') {
        segs.push({ c: 'Z' });
        cx = sx;
        cy = sy;
        lastCtrl = undefined;
        lastCmd = 'Z';
        continue;
      }
    } else if (cmd === '' || cmd === 'Z' || cmd === 'z') {
      return undefined;
    }
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const n = ARG_COUNT[upper]!;
    if (i + n > tokens.length) return undefined;
    const a = tokens.slice(i, i + n).map(Number);
    if (a.some((v) => !Number.isFinite(v))) return undefined;
    i += n;
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    switch (upper) {
      case 'M': {
        cx = a[0]! + ox;
        cy = a[1]! + oy;
        sx = cx;
        sy = cy;
        segs.push({ c: 'M', p: [cx, cy] });
        cmd = rel ? 'l' : 'L'; // implicit lineto after the first pair
        lastCtrl = undefined;
        break;
      }
      case 'L':
        cx = a[0]! + ox;
        cy = a[1]! + oy;
        segs.push({ c: 'L', p: [cx, cy] });
        lastCtrl = undefined;
        break;
      case 'H':
        cx = a[0]! + ox;
        segs.push({ c: 'L', p: [cx, cy] });
        lastCtrl = undefined;
        break;
      case 'V':
        cy = a[0]! + oy;
        segs.push({ c: 'L', p: [cx, cy] });
        lastCtrl = undefined;
        break;
      case 'C': {
        const c1: Pt = [a[0]! + ox, a[1]! + oy];
        const c2: Pt = [a[2]! + ox, a[3]! + oy];
        cx = a[4]! + ox;
        cy = a[5]! + oy;
        segs.push({ c: 'C', c1, c2, p: [cx, cy] });
        lastCtrl = c2;
        break;
      }
      case 'S': {
        const c1: Pt = lastCtrl !== undefined && (lastCmd === 'C' || lastCmd === 'S') ? [2 * cx - lastCtrl[0], 2 * cy - lastCtrl[1]] : [cx, cy];
        const c2: Pt = [a[0]! + ox, a[1]! + oy];
        cx = a[2]! + ox;
        cy = a[3]! + oy;
        segs.push({ c: 'C', c1, c2, p: [cx, cy] });
        lastCtrl = c2;
        break;
      }
      case 'Q': {
        const c1: Pt = [a[0]! + ox, a[1]! + oy];
        cx = a[2]! + ox;
        cy = a[3]! + oy;
        segs.push({ c: 'Q', c1, p: [cx, cy] });
        lastCtrl = c1;
        break;
      }
      case 'T': {
        const c1: Pt = lastCtrl !== undefined && (lastCmd === 'Q' || lastCmd === 'T') ? [2 * cx - lastCtrl[0], 2 * cy - lastCtrl[1]] : [cx, cy];
        cx = a[0]! + ox;
        cy = a[1]! + oy;
        segs.push({ c: 'Q', c1, p: [cx, cy] });
        lastCtrl = c1;
        break;
      }
      case 'A': {
        cx = a[5]! + ox;
        cy = a[6]! + oy;
        segs.push({ c: 'A', rest: [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!], p: [cx, cy] });
        lastCtrl = undefined;
        break;
      }
      default:
        return undefined;
    }
    lastCmd = upper;
  }
  return segs.length > 0 && segs[0]!.c === 'M' ? segs : undefined;
}

const fmt = (n: number): string => {
  const r = Math.round(n * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
};
const pt2 = (p: Pt): string => `${fmt(p[0])} ${fmt(p[1])}`;

function dist(a: Pt, b: Pt): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function cubicAt(p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

function quadAt(p0: Pt, p1: Pt, p2: Pt, t: number): Pt {
  const u = 1 - t;
  return [u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]];
}

interface SketchProfile {
  /** Maximum perpendicular jitter (path units) and its length-proportional term. */
  readonly ampMin: number;
  readonly ampMax: number;
  readonly ampPerLen: number;
  /** Target sub-segment length. */
  readonly step: number;
  readonly minSteps: number;
  readonly maxSteps: number;
  /** Alternate the sign of every offset (scribble oscillation). */
  readonly alternate: boolean;
}

const PROFILES: Readonly<Record<'lineSketchFreehand' | 'lineSketchScribble', SketchProfile>> = {
  lineSketchFreehand: { ampMin: 0.25, ampMax: 1.4, ampPerLen: 0.012, step: 14, minSteps: 2, maxSteps: 14, alternate: false },
  lineSketchScribble: { ampMin: 0.9, ampMax: 3.6, ampPerLen: 0.035, step: 5, minSteps: 4, maxSteps: 30, alternate: true },
};

/**
 * Deterministically perturbs an SVG path into a hand-drawn look (`EG_LineSketchType`).
 *
 * - `lineSketchNone` (and any unknown type / unparsable path): returns `d` unchanged;
 * - `lineSketchCurved`: bows each straight edge into one smooth quadratic curve;
 * - `lineSketchFreehand`: subtle organic jitter along each edge;
 * - `lineSketchScribble`: heavy sign-alternating oscillation.
 *
 * Sub-path start/end points are preserved so closed shapes stay closed. The output depends only on `(d, sketchType, seed)`
 * (mulberry32 PRNG keyed on `seed` ⊕ FNV(type)); identical inputs always produce byte-identical strings.
 * `options.scale` multiplies jitter amplitudes for paths expressed in non-pt units.
 */
export function perturbSvgPathSketchy(d: string, sketchType: LineSketchType | string, seed: number, options: { readonly scale?: number } = {}): string {
  if (sketchType !== 'lineSketchCurved' && sketchType !== 'lineSketchFreehand' && sketchType !== 'lineSketchScribble') return d;
  const parsed = parsePathData(d);
  if (parsed === undefined) return d;
  // Make the implicit closing edge of each `Z` explicit so it is sketched like every other edge.
  const segs: Seg[] = [];
  let subStart: Pt = [0, 0];
  let last: Pt = [0, 0];
  for (const seg of parsed) {
    if (seg.c === 'M') subStart = seg.p;
    if (seg.c === 'Z') {
      if (dist(last, subStart) > 0.01) segs.push({ c: 'L', p: subStart });
      last = subStart;
    } else {
      last = seg.p;
    }
    segs.push(seg);
  }
  const rnd = mulberry32((Number.isFinite(seed) ? Math.trunc(seed) : 0) ^ typeSalt(sketchType));
  const scale = options.scale !== undefined && Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 1;
  const out: string[] = [];
  let cur: Pt = [0, 0];
  let flip = 1;

  /** Perpendicular offset of the point at `t` along `a → b`. */
  const jitterPoint = (a: Pt, b: Pt, t: number, amp: number, alternate: boolean): Pt => {
    const len = dist(a, b) || 1;
    const nx = -(b[1] - a[1]) / len;
    const ny = (b[0] - a[0]) / len;
    let off = (rnd() * 2 - 1) * amp;
    if (alternate) {
      flip = -flip;
      off = flip * Math.abs(off) * (0.6 + rnd() * 0.4);
    }
    return [a[0] + (b[0] - a[0]) * t + nx * off, a[1] + (b[1] - a[1]) * t + ny * off];
  };

  const emitPolyline = (points: readonly Pt[], profile: SketchProfile): void => {
    // `points[0]` is the current point; interior points are jittered, the last point is exact.
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1]!;
      const b = points[k]!;
      const len = dist(a, b);
      const steps = Math.max(profile.minSteps, Math.min(profile.maxSteps, Math.ceil(len / profile.step)));
      const amp = Math.min(profile.ampMax, Math.max(profile.ampMin, len * profile.ampPerLen)) * scale;
      for (let s = 1; s < steps; s++) out.push(`L ${pt2(jitterPoint(a, b, s / steps, amp, profile.alternate))}`);
      out.push(`L ${pt2(b)}`);
    }
  };

  const curved = sketchType === 'lineSketchCurved';
  const profile = curved ? undefined : PROFILES[sketchType];

  for (const seg of segs) {
    switch (seg.c) {
      case 'M':
        out.push(`M ${pt2(seg.p)}`);
        cur = seg.p;
        break;
      case 'Z':
        out.push('Z');
        break;
      case 'L': {
        if (curved) {
          const len = dist(cur, seg.p);
          if (len < 0.01) {
            out.push(`L ${pt2(seg.p)}`);
          } else {
            const bow = (0.05 + rnd() * 0.07) * (rnd() < 0.5 ? -1 : 1);
            const mx = (cur[0] + seg.p[0]) / 2;
            const my = (cur[1] + seg.p[1]) / 2;
            const nx = -(seg.p[1] - cur[1]);
            const ny = seg.p[0] - cur[0];
            const ctrl: Pt = [mx + nx * bow * scale, my + ny * bow * scale];
            out.push(`Q ${pt2(ctrl)} ${pt2(seg.p)}`);
          }
        } else {
          emitPolyline([cur, seg.p], profile!);
        }
        cur = seg.p;
        break;
      }
      case 'Q': {
        if (curved) {
          const j = (): number => (rnd() * 2 - 1) * 0.04 * dist(cur, seg.p) * scale;
          out.push(`Q ${pt2([seg.c1[0] + j(), seg.c1[1] + j()])} ${pt2(seg.p)}`);
        } else {
          const n = Math.max(4, Math.min(24, Math.ceil((dist(cur, seg.c1) + dist(seg.c1, seg.p)) / 10)));
          const pts: Pt[] = [cur];
          for (let s = 1; s < n; s++) pts.push(quadAt(cur, seg.c1, seg.p, s / n));
          pts.push(seg.p);
          emitPolyline(pts, profile!);
        }
        cur = seg.p;
        break;
      }
      case 'C': {
        if (curved) {
          const j = (): number => (rnd() * 2 - 1) * 0.04 * dist(cur, seg.p) * scale;
          out.push(`C ${pt2([seg.c1[0] + j(), seg.c1[1] + j()])} ${pt2([seg.c2[0] + j(), seg.c2[1] + j()])} ${pt2(seg.p)}`);
        } else {
          const n = Math.max(4, Math.min(24, Math.ceil((dist(cur, seg.c1) + dist(seg.c1, seg.c2) + dist(seg.c2, seg.p)) / 10)));
          const pts: Pt[] = [cur];
          for (let s = 1; s < n; s++) pts.push(cubicAt(cur, seg.c1, seg.c2, seg.p, s / n));
          pts.push(seg.p);
          emitPolyline(pts, profile!);
        }
        cur = seg.p;
        break;
      }
      case 'A':
        // Arcs keep their exact geometry: only the endpoints are shared with perturbed neighbours.
        out.push(`A ${seg.rest.map(fmt).join(' ')} ${pt2(seg.p)}`);
        cur = seg.p;
        break;
    }
  }
  return out.join(' ');
}
