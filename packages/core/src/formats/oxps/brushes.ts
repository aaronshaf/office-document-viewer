import type { ContentTypes } from '../../archive/opc.js';
import { getPartBytes, hasPart, type Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type {
  AssetEntry,
  PdfGradientStop,
  PdfImagePlacement,
  PdfLinearGradient,
  PdfRadialGradient,
} from '../../ir/types.js';
import { childElements, firstChild, getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import {
  OXPS_KEY_NS,
  XAML_KEY_NS,
  XPS_KEY_NS,
  XPS_TO_PT,
  parseOxpsXmlPart,
  resolveOxpsUri,
} from './parts.js';
import {
  IDENTITY_MATRIX,
  isSingularMatrix,
  matrixScale,
  multiplyOxpsMatrix,
  parseOxpsColor,
  parseOxpsMatrix,
  transformPointPt,
  type Matrix,
} from './pathData.js';

export interface OxpsResourceEntry {
  readonly element: XmlElement;
  readonly basePartPath: string;
}

export interface OxpsResourceScope {
  readonly entries: ReadonlyMap<string, OxpsResourceEntry>;
  readonly parent?: OxpsResourceScope;
}

const STATIC_RESOURCE_RE = /^\{StaticResource\s+([^}\s]+)\s*\}$/;

function getResourceKey(el: XmlElement): string | undefined {
  return (
    getAttr(el, OXPS_KEY_NS, 'Key') ??
    getAttr(el, XPS_KEY_NS, 'Key') ??
    getAttr(el, XAML_KEY_NS, 'Key') ??
    getAttrLocal(el, 'Key')
  );
}

/**
 * Builds a lexical `ResourceDictionary` scope from `<FixedPage.Resources>` or `<Canvas.Resources>`,
 * supporting both inline entries and remote `Source="..."` `.dict` parts.
 */
export function buildOxpsResourceScope(
  resourcesPropEl: XmlElement | undefined,
  basePartPath: string,
  parentScope: OxpsResourceScope | undefined,
  archive: Archive,
  diagnostics: DiagnosticCollector,
): OxpsResourceScope | undefined {
  if (resourcesPropEl === undefined) return parentScope;
  const dictEl = firstChild(resourcesPropEl, undefined, 'ResourceDictionary');
  if (dictEl === undefined) return parentScope;

  const entries = new Map<string, OxpsResourceEntry>();
  const remoteSource = getAttrLocal(dictEl, 'Source');
  if (remoteSource !== undefined && remoteSource.trim() !== '') {
    const dictPath = resolveOxpsUri(archive, basePartPath, remoteSource);
    if (dictPath === undefined || !hasPart(archive, dictPath)) {
      diagnostics.warn('MISSING_RESOURCE_DICT', basePartPath, `Remote ResourceDictionary not found: ${remoteSource}`);
    } else {
      try {
        const remoteRoot = parseOxpsXmlPart(archive, dictPath);
        for (const child of childElements(remoteRoot)) {
          const key = getResourceKey(child);
          if (key !== undefined && key !== '' && !entries.has(key)) {
            entries.set(key, { element: child, basePartPath: dictPath });
          }
        }
      } catch (error) {
        if (error instanceof DocumentParseError) {
          diagnostics.warn(error.code, dictPath, `Remote ResourceDictionary could not be parsed: ${error.message}`);
        } else {
          throw error;
        }
      }
    }
  } else {
    for (const child of childElements(dictEl)) {
      const key = getResourceKey(child);
      if (key !== undefined && key !== '' && !entries.has(key)) {
        entries.set(key, { element: child, basePartPath });
      }
    }
  }

  if (entries.size === 0) return parentScope;
  return parentScope !== undefined ? { entries, parent: parentScope } : { entries };
}

export function extractStaticResourceKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const m = STATIC_RESOURCE_RE.exec(value.trim());
  return m === null ? undefined : (m[1] as string);
}

export function resolveStaticResource(
  key: string,
  scope: OxpsResourceScope | undefined,
): OxpsResourceEntry | undefined {
  let cur = scope;
  while (cur !== undefined) {
    const hit = cur.entries.get(key);
    if (hit !== undefined) return hit;
    cur = cur.parent;
  }
  return undefined;
}

/**
 * Resolves a matrix from an attribute (inline 6-tuple or `{StaticResource Key}`) or dot-property child
 * (`<Canvas.RenderTransform>`, `<Path.RenderTransform>`, `<LinearGradientBrush.Transform>`, etc.).
 */
export function resolveOxpsMatrixProperty(
  el: XmlElement,
  attrName: string,
  propElemName: string,
  scope: OxpsResourceScope | undefined,
): Matrix | undefined {
  const attr = getAttrLocal(el, attrName);
  if (attr !== undefined) {
    const resKey = extractStaticResourceKey(attr);
    if (resKey !== undefined) {
      const entry = resolveStaticResource(resKey, scope);
      if (entry !== undefined && entry.element.localName === 'MatrixTransform') {
        return parseOxpsMatrix(getAttrLocal(entry.element, 'Matrix'));
      }
      return undefined;
    }
    return parseOxpsMatrix(attr);
  }

  const propEl = firstChild(el, undefined, propElemName);
  if (propEl === undefined) return undefined;
  const mt = firstChild(propEl, undefined, 'MatrixTransform');
  if (mt !== undefined) {
    return parseOxpsMatrix(getAttrLocal(mt, 'Matrix'));
  }
  return undefined;
}

const SUPPORTED_RASTER_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

function isJpegXrBytes(bytes: Uint8Array): boolean {
  // ITU-T T.832 / HD Photo TIFF-like header: 'II' (0x49, 0x49) + version 0xBC
  return bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0xbc;
}

function detectOxpsImageMime(bytes: Uint8Array, partPath: string, contentTypes?: ContentTypes): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (isJpegXrBytes(bytes)) {
    return 'image/jxr';
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return 'image/tiff';
  }
  const dot = partPath.lastIndexOf('.');
  const ext = dot === -1 ? '' : partPath.slice(dot + 1).toLowerCase();
  if (ext === 'wdp' || ext === 'jxr' || ext === 'hdp') return 'image/jxr';
  const byExt = SUPPORTED_RASTER_EXT[ext];
  if (byExt !== undefined) return byExt;
  return contentTypes?.contentTypeOf(partPath) ?? 'application/octet-stream';
}

export class OxpsImageRegistry {
  private readonly byPath = new Map<string, string>();
  private readonly assetsRecord: Record<string, AssetEntry> = {};
  private nextId = 1;

  constructor(
    private readonly archive: Archive,
    private readonly diagnostics: DiagnosticCollector,
    private readonly contentTypes?: ContentTypes,
  ) {}

  registerImage(sourcePart: string, rawImageSource: string): string | undefined {
    const partPath = resolveOxpsUri(this.archive, sourcePart, rawImageSource);
    if (partPath === undefined || !hasPart(this.archive, partPath)) {
      this.diagnostics.warn('MISSING_IMAGE', sourcePart, `Referenced image part not found: ${rawImageSource}`);
      return undefined;
    }

    const lower = partPath.toLowerCase();
    const existing = this.byPath.get(lower);
    if (existing !== undefined) return existing;

    const bytes = getPartBytes(this.archive, partPath);
    const mimeType = detectOxpsImageMime(bytes, partPath, this.contentTypes);
    if (mimeType === 'image/jxr' || mimeType === 'image/vnd.ms-photo') {
      this.diagnostics.warn(
        'UNSUPPORTED_IMAGE_FORMAT',
        partPath,
        `JPEG-XR / HD Photo image (${partPath}) is not supported for native raster rendering`,
      );
      return undefined;
    }
    if (
      mimeType !== 'image/png' &&
      mimeType !== 'image/jpeg' &&
      mimeType !== 'image/gif' &&
      mimeType !== 'image/webp' &&
      mimeType !== 'image/tiff'
    ) {
      this.diagnostics.warn(
        'UNSUPPORTED_IMAGE_FORMAT',
        partPath,
        `Unsupported image format ${mimeType} for ${partPath}`,
      );
      return undefined;
    }

    const id = `oxps-img-${this.nextId}`;
    this.nextId += 1;
    const fileName = partPath.slice(partPath.lastIndexOf('/') + 1);
    this.assetsRecord[id] = { id, mimeType, bytes, fileName };
    this.byPath.set(lower, id);
    return id;
  }

  get assets(): Readonly<Record<string, AssetEntry>> {
    return this.assetsRecord;
  }
}

export type ResolvedOxpsBrush =
  | { readonly kind: 'solid'; readonly color: string; readonly opacity: number }
  | { readonly kind: 'linearGradient'; readonly gradient: PdfLinearGradient; readonly opacity: number }
  | { readonly kind: 'radialGradient'; readonly gradient: PdfRadialGradient; readonly opacity: number }
  | { readonly kind: 'image'; readonly placement: PdfImagePlacement }
  | {
      readonly kind: 'visual';
      readonly visualEl: XmlElement;
      readonly basePartPath: string;
      readonly tileMatrix: Matrix;
      readonly opacity: number;
    };

function parsePoint2(raw: string | undefined): readonly [number, number] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return undefined;
  return [parts[0] as number, parts[1] as number];
}

function parseRect4(raw: string | undefined): readonly [number, number, number, number] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0] as number, parts[1] as number, parts[2] as number, parts[3] as number];
}

function parseOpacity(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return n <= 0 ? 0 : n >= 1 ? 1 : n;
}

function parseGradientStops(brushEl: XmlElement): PdfGradientStop[] {
  const propName = `${brushEl.localName}.GradientStops`;
  const stopsContainer = firstChild(brushEl, undefined, propName) ?? brushEl;
  const rawStops: Array<{ offset: number; color: string }> = [];
  for (const child of childElements(stopsContainer, undefined, 'GradientStop')) {
    const offsetRaw = Number(getAttrLocal(child, 'Offset') ?? '0');
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.min(1, offsetRaw)) : 0;
    const parsedColor = parseOxpsColor(getAttrLocal(child, 'Color'));
    if (parsedColor !== undefined) {
      rawStops.push({ offset, color: parsedColor.color });
    }
  }
  rawStops.sort((a, b) => a.offset - b.offset);
  return rawStops;
}

function resolveBrushElement(
  brushEl: XmlElement,
  brushBasePart: string,
  scope: OxpsResourceScope | undefined,
  ctm: Matrix,
  elementOpacity: number,
  imageRegistry: OxpsImageRegistry,
  altText?: string,
): ResolvedOxpsBrush | undefined {
  const brushOpacity = parseOpacity(getAttrLocal(brushEl, 'Opacity'));
  const opacity = elementOpacity * brushOpacity;

  if (brushEl.localName === 'SolidColorBrush') {
    const parsed = parseOxpsColor(getAttrLocal(brushEl, 'Color'));
    if (parsed === undefined) return undefined;
    return { kind: 'solid', color: parsed.color, opacity: opacity * parsed.alpha };
  }

  const localTransform = resolveOxpsMatrixProperty(
    brushEl,
    'Transform',
    `${brushEl.localName}.Transform`,
    scope,
  );
  const effectiveCtm = localTransform !== undefined ? multiplyOxpsMatrix(localTransform, ctm) : ctm;
  if (isSingularMatrix(effectiveCtm)) return undefined;

  if (brushEl.localName === 'LinearGradientBrush') {
    const start = parsePoint2(getAttrLocal(brushEl, 'StartPoint')) ?? [0, 0];
    const end = parsePoint2(getAttrLocal(brushEl, 'EndPoint')) ?? [0, 0];
    const [x1, y1] = transformPointPt(start[0], start[1], effectiveCtm, XPS_TO_PT);
    const [x2, y2] = transformPointPt(end[0], end[1], effectiveCtm, XPS_TO_PT);
    const stops = parseGradientStops(brushEl);
    if (stops.length === 0) return undefined;
    return {
      kind: 'linearGradient',
      gradient: { x1, y1, x2, y2, stops },
      opacity,
    };
  }

  if (brushEl.localName === 'RadialGradientBrush') {
    const center = parsePoint2(getAttrLocal(brushEl, 'Center')) ?? [0, 0];
    const origin = parsePoint2(getAttrLocal(brushEl, 'GradientOrigin')) ?? center;
    const rx = Math.max(0, Number(getAttrLocal(brushEl, 'RadiusX') ?? '0') || 0);
    const ry = Math.max(0, Number(getAttrLocal(brushEl, 'RadiusY') ?? '0') || 0);
    const [cx, cy] = transformPointPt(center[0], center[1], effectiveCtm, XPS_TO_PT);
    const [fx, fy] = transformPointPt(origin[0], origin[1], effectiveCtm, XPS_TO_PT);
    const { sx, sy } = matrixScale(effectiveCtm);
    const r = Math.max(rx * sx, ry * sy) * XPS_TO_PT;
    const stops = parseGradientStops(brushEl);
    if (stops.length === 0) return undefined;
    return {
      kind: 'radialGradient',
      gradient: { fx, fy, fr: 0, cx, cy, r, stops },
      opacity,
    };
  }

  if (brushEl.localName === 'ImageBrush') {
    const imageSource = getAttrLocal(brushEl, 'ImageSource');
    if (imageSource === undefined || imageSource.trim() === '') return undefined;
    const assetId = imageRegistry.registerImage(brushBasePart, imageSource);
    if (assetId === undefined) return undefined;
    const viewport = parseRect4(getAttrLocal(brushEl, 'Viewport')) ?? [0, 0, 0, 0];
    const [vx, vy, vw, vh] = viewport;
    const corners = [
      transformPointPt(vx, vy, effectiveCtm, XPS_TO_PT),
      transformPointPt(vx + vw, vy, effectiveCtm, XPS_TO_PT),
      transformPointPt(vx + vw, vy + vh, effectiveCtm, XPS_TO_PT),
      transformPointPt(vx, vy + vh, effectiveCtm, XPS_TO_PT),
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of corners) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const placement: PdfImagePlacement = {
      assetId,
      xPt: minX,
      yPt: minY,
      widthPt: Math.max(0, maxX - minX),
      heightPt: Math.max(0, maxY - minY),
      ...(opacity < 0.999 ? { opacity } : {}),
      ...(altText !== undefined && altText !== '' ? { alt: altText } : {}),
    };
    return { kind: 'image', placement };
  }

  if (brushEl.localName === 'VisualBrush') {
    const viewbox = parseRect4(getAttrLocal(brushEl, 'Viewbox'));
    const viewport = parseRect4(getAttrLocal(brushEl, 'Viewport'));
    let tileMatrix: Matrix = IDENTITY_MATRIX;
    if (viewbox !== undefined && viewport !== undefined && viewbox[2] > 0 && viewbox[3] > 0) {
      const sx = viewport[2] / viewbox[2];
      const sy = viewport[3] / viewbox[3];
      const tx = viewport[0] - viewbox[0] * sx;
      const ty = viewport[1] - viewbox[1] * sy;
      tileMatrix = [sx, 0, 0, sy, tx, ty];
    }
    if (localTransform !== undefined) {
      tileMatrix = multiplyOxpsMatrix(tileMatrix, localTransform);
    }

    const visualAttr = getAttrLocal(brushEl, 'Visual');
    const visualKey = extractStaticResourceKey(visualAttr);
    if (visualKey !== undefined) {
      const resolved = resolveStaticResource(visualKey, scope);
      if (resolved !== undefined) {
        return {
          kind: 'visual',
          visualEl: resolved.element,
          basePartPath: resolved.basePartPath,
          tileMatrix,
          opacity,
        };
      }
    }
    const visualProp = firstChild(brushEl, undefined, 'VisualBrush.Visual');
    const visualChild = visualProp !== undefined ? childElements(visualProp)[0] : undefined;
    if (visualChild !== undefined) {
      return { kind: 'visual', visualEl: visualChild, basePartPath: brushBasePart, tileMatrix, opacity };
    }
  }

  return undefined;
}

/**
 * Resolves a brush property (`Fill`, `Stroke`) from either an attribute (inline color or `{StaticResource Key}`)
 * or a dot-named property child (`<Path.Fill>`, `<Path.Stroke>`, `<Glyphs.Fill>`).
 */
export function resolveOxpsBrush(
  el: XmlElement,
  attrName: string,
  propElemName: string,
  scope: OxpsResourceScope | undefined,
  basePartPath: string,
  ctm: Matrix,
  elementOpacity: number,
  imageRegistry: OxpsImageRegistry,
  altText?: string,
  depth = 0,
): ResolvedOxpsBrush | undefined {
  if (depth > 8) return undefined;

  const attr = getAttrLocal(el, attrName);
  if (attr !== undefined) {
    const resKey = extractStaticResourceKey(attr);
    if (resKey !== undefined) {
      const entry = resolveStaticResource(resKey, scope);
      if (entry === undefined) return undefined;
      return resolveBrushElement(
        entry.element,
        entry.basePartPath,
        scope,
        ctm,
        elementOpacity,
        imageRegistry,
        altText,
      );
    }
    const parsedColor = parseOxpsColor(attr);
    if (parsedColor === undefined) return undefined;
    return { kind: 'solid', color: parsedColor.color, opacity: elementOpacity * parsedColor.alpha };
  }

  const propEl = firstChild(el, undefined, propElemName);
  if (propEl === undefined) return undefined;
  const brushChild = childElements(propEl)[0];
  if (brushChild === undefined) return undefined;
  return resolveBrushElement(
    brushChild,
    basePartPath,
    scope,
    ctm,
    elementOpacity,
    imageRegistry,
    altText,
  );
}
