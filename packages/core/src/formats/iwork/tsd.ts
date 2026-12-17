import type { AssetEntry } from '../../ir/types.js';
import type { IworkGraph, IworkMediaAsset } from './container.js';
import {
  decodeProtoFields,
  decodeRefId,
  getBool,
  getFields,
  getFloat,
  getMessageFields,
  getRefId,
  getString,
  getUint,
  readFloat64,
  type IwaArchiveObject,
  type ProtoField,
} from './protobuf.js';

/**
 * Empirically verified Apple iWork `MessageInfo.type` registry across Pages, Keynote, and Numbers.
 * Shared across `tsd.ts`, `pages.ts`, and `keynote.ts`.
 */
export const IWORK_MESSAGE_TYPES = {
  // Keynote (KN) / Numbers (TN) share 1 & 2, disambiguated by Slide (4/5) vs Sheet/Calc (12006+)
  KN_DOCUMENT: 1,
  KN_SHOW: 2,
  KN_UI_STATE: 3,
  KN_SLIDE_NODE: 4,
  KN_SLIDE: 5,
  KN_PLACEHOLDER: 7,
  KN_SLIDE_STYLE: 9,
  KN_THEME: 10,
  KN_SLIDE_LAYOUT: 19,

  TN_DOCUMENT: 1,
  TN_SHEET: 2,

  // Text / Shape (TSWP)
  TSWP_STORAGE: 2001,
  TSWP_FOOTNOTE_REF: 2008,
  TSWP_SHAPE_INFO: 2011,
  TSWP_PARAGRAPH_STYLE: 2021,
  TSWP_CHARACTER_STYLE: 2022,
  TSWP_LIST_STYLE: 2023,
  TSWP_SHAPE_STYLE: 2025,
  TSWP_DROP_CAP_STYLE: 2032,
  TSWP_HYPERLINK_FIELD: 2032,
  TSWP_LIST_STYLE_ALT: 2043,

  // Shared Drawing (TSD)
  TSD_SHAPE: 3004,
  TSD_IMAGE: 3005,
  TSD_MASK: 3006,
  TSD_MOVIE: 3007,
  TSD_GROUP: 3008,
  TSD_CONNECTION_LINE: 3009,
  TSD_MEDIA_STYLE: 3016,
  TSD_SHAPE_STYLE: 3025,
  TSD_GUIDE_STORAGE: 3047,
  TSD_THEME_PRESET: 3091,

  // Tables (TST)
  TST_TABLE_INFO: 6000,
  TST_TABLE_MODEL: 6001,
  TST_TILE: 6002,
  TST_TABLE_STYLE: 6003,
  TST_CELL_STYLE: 6004,
  TST_TABLE_DATA_LIST: 6005,
  TST_HEADER_STORAGE_BUCKET: 6006,
  TST_WP_TABLE_INFO: 6008,
  TST_RICH_TEXT_PAYLOAD: 6218,
  TST_TABLE_STYLE_PRESET: 6247,

  // Pages (TP)
  TP_DOCUMENT: 10000,
  TP_SECTION: 10001,

  // Persistence / Container (TSP)
  TSP_PACKAGE_METADATA: 11006,
  TSP_DOCUMENT_METADATA: 11011,
  TSP_COLOR_SWATCH: 11014,
  TSP_COLOR_LIST: 11015,
} as const;

export interface TsdGeometry {
  readonly xPt: number;
  readonly yPt: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly angleDeg: number;
  readonly flags: number;
}

export interface TsdGradientStop {
  readonly color: string;
  readonly offset: number;
}

export type TsdFill =
  | { readonly kind: 'solid'; readonly color: string }
  | {
      readonly kind: 'gradient';
      readonly gradientKind: 'linear' | 'radial';
      readonly angleDeg: number;
      readonly opacity: number;
      readonly stops: readonly TsdGradientStop[];
    }
  | {
      readonly kind: 'image';
      readonly technique: 'tile' | 'scale-to-fit' | 'scale-to-fill' | 'stretch' | 'original-size';
      readonly dataId?: number;
      readonly asset?: IworkMediaAsset;
      readonly tintColor?: string;
      readonly widthPt?: number;
      readonly heightPt?: number;
    };

export interface TsdStroke {
  readonly color: string;
  readonly widthPt: number;
  readonly dashStyle: 'solid' | 'dashed' | 'none';
  readonly dashArray?: readonly number[];
  readonly dashPhasePt?: number;
  readonly lineCap: 'butt' | 'round' | 'square';
  readonly lineJoin: 'miter' | 'round' | 'bevel';
  readonly miterLimit?: number;
}

export interface TstParsedTable {
  readonly tableName?: string;
  readonly rows: number;
  readonly columns: number;
  readonly headerRows: number;
  readonly headerColumns: number;
  readonly footerRows: number;
  readonly cells: string[][];
}

const APPLE_EPOCH_UNIX_OFFSET_SEC = 978307200;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function toByteHex(value01: number): string {
  return Math.round(clamp01(value01) * 255)
    .toString(16)
    .padStart(2, '0');
}

function formatCssColor(r: number, g: number, b: number, a: number): string {
  const alpha = clamp01(a);
  if (alpha >= 0.999) {
    return `#${toByteHex(r)}${toByteHex(g)}${toByteHex(b)}`;
  }
  const r255 = Math.round(clamp01(r) * 255);
  const g255 = Math.round(clamp01(g) * 255);
  const b255 = Math.round(clamp01(b) * 255);
  const alphaRounded = Math.round(alpha * 1000) / 1000;
  return `rgba(${r255}, ${g255}, ${b255}, ${alphaRounded})`;
}

/**
 * Decodes a `TSP.Color` (or wrapped `TSP.Color` swatch) protobuf payload into CSS `#rrggbb` or `rgba(...)`.
 */
export function parseTspColor(bytes: Uint8Array): string | undefined {
  let fields = decodeProtoFields(bytes);
  if (fields.length === 0) return undefined;

  // Handle swatch wrapper (`type 11014`) whose field 1 is an embedded `TSP.Color`.
  const f1 = fields.find((f) => f.fieldNumber === 1);
  if (f1?.wireType === 2 && f1.bytes !== undefined) {
    fields = decodeProtoFields(f1.bytes);
  }

  const model = getUint(fields, 1) ?? 1;
  const a = getFloat(fields, 6) ?? 1;

  const rField = getFloat(fields, 3);
  const gField = getFloat(fields, 4);
  const bField = getFloat(fields, 5);

  if (model === 3) {
    // CMYK model (fields 7..10 = c, m, y, k)
    const c = getFloat(fields, 7);
    const m = getFloat(fields, 8);
    const y = getFloat(fields, 9);
    const k = getFloat(fields, 10);
    if (c !== undefined && m !== undefined && y !== undefined && k !== undefined) {
      const r = (1 - clamp01(c)) * (1 - clamp01(k));
      const g = (1 - clamp01(m)) * (1 - clamp01(k));
      const b = (1 - clamp01(y)) * (1 - clamp01(k));
      return formatCssColor(r, g, b, a);
    }
  }

  if (model === 2) {
    const w = getFloat(fields, 11) ?? rField;
    if (w !== undefined) {
      return formatCssColor(w, w, w, a);
    }
  }

  if (rField !== undefined || gField !== undefined || bField !== undefined) {
    return formatCssColor(rField ?? 0, gField ?? 0, bField ?? 0, a);
  }

  const whiteFallback = getFloat(fields, 11);
  if (whiteFallback !== undefined) {
    return formatCssColor(whiteFallback, whiteFallback, whiteFallback, a);
  }

  return undefined;
}

function parsePoint(bytes: Uint8Array): { x: number; y: number } {
  const fields = decodeProtoFields(bytes);
  return {
    x: getFloat(fields, 1) ?? 0,
    y: getFloat(fields, 2) ?? 0,
  };
}

function parseSize(bytes: Uint8Array): { width: number; height: number } {
  const fields = decodeProtoFields(bytes);
  return {
    width: getFloat(fields, 1) ?? 0,
    height: getFloat(fields, 2) ?? 0,
  };
}

/**
 * Decodes a `TSD.GeometryArchive` into 72-DPI top-left Y-down coordinates and rotation degrees.
 */
export function parseTsdGeometry(bytes: Uint8Array): TsdGeometry | undefined {
  const fields = decodeProtoFields(bytes);
  if (fields.length === 0) return undefined;

  const posField = fields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  const sizeField = fields.find((f) => f.fieldNumber === 2 && f.wireType === 2);
  const pos = posField?.bytes ? parsePoint(posField.bytes) : { x: 0, y: 0 };
  const size = sizeField?.bytes ? parseSize(sizeField.bytes) : { width: 0, height: 0 };
  const flags = getUint(fields, 3) ?? 0;
  const angleDeg = getFloat(fields, 4) ?? 0;

  return {
    xPt: pos.x,
    yPt: pos.y,
    widthPt: size.width,
    heightPt: size.height,
    angleDeg,
    flags,
  };
}

const IMAGE_FILL_TECHNIQUES: readonly (
  'tile' | 'scale-to-fit' | 'scale-to-fill' | 'stretch' | 'original-size'
)[] = ['tile', 'scale-to-fit', 'scale-to-fill', 'stretch', 'original-size'];

/**
 * Decodes a `TSD.FillArchive` (solid color, linear/radial gradient, or image fill).
 */
export function parseTsdFill(bytes: Uint8Array, graph?: IworkGraph): TsdFill | undefined {
  const fields = decodeProtoFields(bytes);
  if (fields.length === 0) return undefined;

  // Field 1: solid TSP.Color
  const colorField = fields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  if (colorField?.bytes !== undefined) {
    const color = parseTspColor(colorField.bytes);
    if (color !== undefined) return { kind: 'solid', color };
  }

  // Field 2: TSD.GradientArchive
  const gradField = fields.find((f) => f.fieldNumber === 2 && f.wireType === 2);
  if (gradField?.bytes !== undefined) {
    const gf = decodeProtoFields(gradField.bytes);
    const gradType = getUint(gf, 1) ?? 0;
    const opacity = getFloat(gf, 3) ?? 1;
    const angleSub = getMessageFields(gf, 5);
    const angleRad = angleSub ? (getFloat(angleSub, 2) ?? 0) : 0;
    const angleDeg = (angleRad * 180) / Math.PI;

    const stops: TsdGradientStop[] = [];
    for (const stopField of getFields(gf, 2)) {
      if (stopField.wireType !== 2 || stopField.bytes === undefined) continue;
      const sf = decodeProtoFields(stopField.bytes);
      const stopColorBytes = sf.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.bytes;
      const stopColor = stopColorBytes ? parseTspColor(stopColorBytes) : undefined;
      if (stopColor !== undefined) {
        stops.push({
          color: stopColor,
          offset: clamp01(getFloat(sf, 2) ?? 0),
        });
      }
    }

    return {
      kind: 'gradient',
      gradientKind: gradType === 1 ? 'radial' : 'linear',
      angleDeg,
      opacity,
      stops,
    };
  }

  // Field 3: TSD.ImageFillArchive
  const imgField = fields.find((f) => f.fieldNumber === 3 && f.wireType === 2);
  if (imgField?.bytes !== undefined) {
    const imf = decodeProtoFields(imgField.bytes);
    const techIdx = getUint(imf, 2) ?? 2;
    const technique = IMAGE_FILL_TECHNIQUES[techIdx] ?? 'scale-to-fill';
    const tintBytes = imf.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
    const tintColor = tintBytes ? parseTspColor(tintBytes) : undefined;
    const sizeBytes = imf.find((f) => f.fieldNumber === 4 && f.wireType === 2)?.bytes;
    const size = sizeBytes ? parseSize(sizeBytes) : undefined;
    const dataId = getRefId(imf, 6) ?? getRefId(imf, 1);
    const asset = dataId !== undefined ? graph?.mediaById.get(dataId) : undefined;

    return {
      kind: 'image',
      technique,
      ...(dataId !== undefined ? { dataId } : {}),
      ...(asset !== undefined ? { asset } : {}),
      ...(tintColor !== undefined ? { tintColor } : {}),
      ...(size !== undefined ? { widthPt: size.width, heightPt: size.height } : {}),
    };
  }

  return undefined;
}

/**
 * Decodes a `TSD.StrokeArchive` into stroke color, width in points, cap/join, and dash pattern.
 */
export function parseTsdStroke(bytes: Uint8Array): TsdStroke | undefined {
  const fields = decodeProtoFields(bytes);
  if (fields.length === 0) return undefined;

  const colorBytes = fields.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.bytes;
  const color = (colorBytes ? parseTspColor(colorBytes) : undefined) ?? '#000000';
  const widthPt = getFloat(fields, 2) ?? 1;
  const capVal = getUint(fields, 3) ?? 0;
  const joinVal = getUint(fields, 4) ?? 0;
  const miterLimit = getFloat(fields, 5);

  const lineCap = capVal === 1 ? 'round' : capVal === 2 ? 'square' : 'butt';
  const lineJoin = joinVal === 1 ? 'round' : joinVal === 2 ? 'bevel' : 'miter';

  let dashStyle: 'solid' | 'dashed' | 'none' = 'solid';
  let dashArray: number[] | undefined;
  let dashPhasePt: number | undefined;

  const patBytes = fields.find((f) => f.fieldNumber === 6 && f.wireType === 2)?.bytes;
  if (patBytes !== undefined) {
    const pf = decodeProtoFields(patBytes);
    const patType = getUint(pf, 1) ?? 1;
    if (patType === 2) {
      dashStyle = 'none';
    } else if (patType === 0) {
      dashStyle = 'dashed';
      dashPhasePt = getFloat(pf, 2);
      const count = getUint(pf, 3) ?? 0;
      const rawPattern: number[] = [];
      for (const f of getFields(pf, 4)) {
        if (f.wireType === 5 && f.fixed32 !== undefined) {
          const val = getFloat([f], 4);
          if (val !== undefined) rawPattern.push(val);
        }
      }
      dashArray = count > 0 ? rawPattern.slice(0, count) : rawPattern.filter((n) => n > 0);
    } else {
      dashStyle = 'solid';
    }
  }

  return {
    color,
    widthPt,
    dashStyle,
    ...(dashArray !== undefined && dashArray.length > 0 ? { dashArray } : {}),
    ...(dashPhasePt !== undefined && dashPhasePt !== 0 ? { dashPhasePt } : {}),
    lineCap,
    lineJoin,
    ...(miterLimit !== undefined ? { miterLimit } : {}),
  };
}

function fmtCoord(n: number): string {
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function buildRectSvgPath(w: number, h: number, rx: number = 0): string {
  if (w <= 0 || h <= 0) return '';
  const r = Math.min(Math.max(rx, 0), w / 2, h / 2);
  if (r <= 0.001) {
    return `M 0 0 L ${fmtCoord(w)} 0 L ${fmtCoord(w)} ${fmtCoord(h)} L 0 ${fmtCoord(h)} Z`;
  }
  const x1 = fmtCoord(w);
  const y1 = fmtCoord(h);
  const rr = fmtCoord(r);
  return [
    `M ${rr} 0`,
    `L ${fmtCoord(w - r)} 0`,
    `A ${rr} ${rr} 0 0 1 ${x1} ${rr}`,
    `L ${x1} ${fmtCoord(h - r)}`,
    `A ${rr} ${rr} 0 0 1 ${fmtCoord(w - r)} ${y1}`,
    `L ${rr} ${y1}`,
    `A ${rr} ${rr} 0 0 1 0 ${fmtCoord(h - r)}`,
    `L 0 ${rr}`,
    `A ${rr} ${rr} 0 0 1 ${rr} 0`,
    'Z',
  ].join(' ');
}

function convertBezierPathElements(
  pathFields: readonly ProtoField[],
  sx: number,
  sy: number,
  flipH: boolean,
  flipV: boolean,
  widthPt: number,
  heightPt: number,
): string {
  const tx = (x: number): string => fmtCoord(flipH ? widthPt - x * sx : x * sx);
  const ty = (y: number): string => fmtCoord(flipV ? heightPt - y * sy : y * sy);

  const commands: string[] = [];
  for (const elemField of getFields(pathFields, 1)) {
    if (elemField.wireType !== 2 || elemField.bytes === undefined) continue;
    const ef = decodeProtoFields(elemField.bytes);
    const op = getUint(ef, 1) ?? 0;
    const pts = getFields(ef, 2)
      .filter((p) => p.wireType === 2 && p.bytes !== undefined)
      .map((p) => parsePoint(p.bytes!));

    if (op === 1 && pts[0] !== undefined) {
      commands.push(`M ${tx(pts[0].x)} ${ty(pts[0].y)}`);
    } else if (op === 2 && pts[0] !== undefined) {
      commands.push(`L ${tx(pts[0].x)} ${ty(pts[0].y)}`);
    } else if (op === 3 && pts.length >= 3) {
      commands.push(
        `C ${tx(pts[0]!.x)} ${ty(pts[0]!.y)} ${tx(pts[1]!.x)} ${ty(pts[1]!.y)} ${tx(pts[2]!.x)} ${ty(pts[2]!.y)}`,
      );
    } else if ((op === 3 || op === 4) && pts.length === 2) {
      commands.push(`Q ${tx(pts[0]!.x)} ${ty(pts[0]!.y)} ${tx(pts[1]!.x)} ${ty(pts[1]!.y)}`);
    } else if (op === 4 && pts.length >= 3) {
      commands.push(
        `C ${tx(pts[0]!.x)} ${ty(pts[0]!.y)} ${tx(pts[1]!.x)} ${ty(pts[1]!.y)} ${tx(pts[2]!.x)} ${ty(pts[2]!.y)}`,
      );
    } else if (op === 5 || (op === 4 && pts.length === 0)) {
      commands.push('Z');
    }
  }
  return commands.join(' ');
}

/**
 * Converts a `TSD.PathSourceArchive` (Bezier, EditableBezier, Scalar, Point, or Callout)
 * into an SVG path `d` string scaled to `widthPt` x `heightPt`.
 */
export function parseTsdPathToSvg(
  pathSourceBytes: Uint8Array,
  widthPt?: number,
  heightPt?: number,
): string {
  const fields = decodeProtoFields(pathSourceBytes);
  if (fields.length === 0) return '';

  const flipH = getBool(fields, 1) ?? false;
  const flipV = getBool(fields, 2) ?? false;

  // Field 5: BezierPathSourceArchive
  const bezierBytes = fields.find((f) => f.fieldNumber === 5 && f.wireType === 2)?.bytes;
  if (bezierBytes !== undefined) {
    const bf = decodeProtoFields(bezierBytes);
    const natBytes = bf.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes;
    const nat = natBytes ? parseSize(natBytes) : { width: widthPt ?? 0, height: heightPt ?? 0 };
    const targetW = widthPt ?? nat.width;
    const targetH = heightPt ?? nat.height;
    const sx = nat.width > 0 && targetW > 0 ? targetW / nat.width : 1;
    const sy = nat.height > 0 && targetH > 0 ? targetH / nat.height : 1;
    const pathBytes = bf.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
    if (pathBytes !== undefined) {
      return convertBezierPathElements(decodeProtoFields(pathBytes), sx, sy, flipH, flipV, targetW, targetH);
    }
  }

  // Field 7: EditableBezierPathSourceArchive
  const editBezierBytes = fields.find((f) => f.fieldNumber === 7 && f.wireType === 2)?.bytes;
  if (editBezierBytes !== undefined) {
    const ef = decodeProtoFields(editBezierBytes);
    const natBytes = ef.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes;
    const nat = natBytes ? parseSize(natBytes) : { width: widthPt ?? 0, height: heightPt ?? 0 };
    const targetW = widthPt ?? nat.width;
    const targetH = heightPt ?? nat.height;
    const sx = nat.width > 0 && targetW > 0 ? targetW / nat.width : 1;
    const sy = nat.height > 0 && targetH > 0 ? targetH / nat.height : 1;
    const directPath = ef.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
    if (directPath !== undefined) {
      return convertBezierPathElements(decodeProtoFields(directPath), sx, sy, flipH, flipV, targetW, targetH);
    }
    // Subpaths in field 1: repeated Subpath { field 1: Node { f1: in, f2: pt, f3: out }, field 2: closed }
    const subpaths = getFields(ef, 1);
    const parts: string[] = [];
    for (const sp of subpaths) {
      if (sp.wireType !== 2 || sp.bytes === undefined) continue;
      const spf = decodeProtoFields(sp.bytes);
      const nodes = getFields(spf, 1)
        .filter((n) => n.wireType === 2 && n.bytes !== undefined)
        .map((n) => {
          const nf = decodeProtoFields(n.bytes!);
          const ptB = nf.find((x) => x.fieldNumber === 2 && x.wireType === 2)?.bytes;
          return ptB ? parsePoint(ptB) : undefined;
        })
        .filter((p): p is { x: number; y: number } => p !== undefined);
      if (nodes.length > 0) {
        const tx = (x: number): string => fmtCoord(flipH ? targetW - x * sx : x * sx);
        const ty = (y: number): string => fmtCoord(flipV ? targetH - y * sy : y * sy);
        parts.push(`M ${tx(nodes[0]!.x)} ${ty(nodes[0]!.y)}`);
        for (let i = 1; i < nodes.length; i++) {
          parts.push(`L ${tx(nodes[i]!.x)} ${ty(nodes[i]!.y)}`);
        }
        if (getBool(spf, 2)) parts.push('Z');
      }
    }
    if (parts.length > 0) return parts.join(' ');
  }

  // Field 4: ScalarPathSourceArchive
  const scalarBytes = fields.find((f) => f.fieldNumber === 4 && f.wireType === 2)?.bytes;
  if (scalarBytes !== undefined) {
    const sf = decodeProtoFields(scalarBytes);
    const kind = getUint(sf, 1) ?? 0;
    const scalar = getFloat(sf, 2) ?? 0;
    const natBytes = sf.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
    const nat = natBytes ? parseSize(natBytes) : { width: widthPt ?? 100, height: heightPt ?? 100 };
    const w = widthPt ?? nat.width;
    const h = heightPt ?? nat.height;

    if (kind === 1 && scalar >= 3) {
      // Regular polygon with `Math.round(scalar)` sides
      const sides = Math.max(3, Math.round(scalar));
      const cx = w / 2;
      const cy = h / 2;
      const rx = w / 2;
      const ry = h / 2;
      const cmds: string[] = [];
      for (let i = 0; i < sides; i++) {
        const theta = -Math.PI / 2 + (2 * Math.PI * i) / sides;
        const px = cx + rx * Math.cos(theta);
        const py = cy + ry * Math.sin(theta);
        cmds.push(`${i === 0 ? 'M' : 'L'} ${fmtCoord(px)} ${fmtCoord(py)}`);
      }
      cmds.push('Z');
      return cmds.join(' ');
    }
    return buildRectSvgPath(w, h, kind === 0 ? scalar : 0);
  }

  // Field 6: CalloutPathSourceArchive
  const calloutBytes = fields.find((f) => f.fieldNumber === 6 && f.wireType === 2)?.bytes;
  if (calloutBytes !== undefined) {
    const cf = decodeProtoFields(calloutBytes);
    const cornerRadius = getFloat(cf, 3) ?? 0;
    const w = widthPt ?? 100;
    const h = heightPt ?? 100;
    return buildRectSvgPath(w, h, cornerRadius);
  }

  // Field 3: PointPathSourceArchive
  const pointBytes = fields.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
  if (pointBytes !== undefined) {
    const pf = decodeProtoFields(pointBytes);
    const kind = getUint(pf, 1) ?? 0;
    const ptBytes = pf.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes;
    const pt = ptBytes ? parsePoint(ptBytes) : { x: 0.5, y: 0.25 };
    const natBytes = pf.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
    const nat = natBytes ? parseSize(natBytes) : { width: widthPt ?? 100, height: heightPt ?? 100 };
    const w = widthPt ?? nat.width;
    const h = heightPt ?? nat.height;
    const sx = nat.width > 0 ? w / nat.width : 1;
    const sy = nat.height > 0 ? h / nat.height : 1;

    if (kind === 0 || kind === 1) {
      // Right / Left arrow parameterized by control point (head start x, shaft inset y)
      const headX = Math.min(Math.max(pt.x * sx, 0), w);
      const shaftTop = Math.min(Math.max(pt.y * sy, 0), h / 2);
      const shaftBot = h - shaftTop;
      const pts: [number, number][] =
        kind === 0
          ? [
              [0, shaftTop],
              [headX, shaftTop],
              [headX, 0],
              [w, h / 2],
              [headX, h],
              [headX, shaftBot],
              [0, shaftBot],
            ]
          : [
              [w, shaftTop],
              [w - headX, shaftTop],
              [w - headX, 0],
              [0, h / 2],
              [w - headX, h],
              [w - headX, shaftBot],
              [w, shaftBot],
            ];
      return (
        pts
          .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'} ${fmtCoord(flipH ? w - x : x)} ${fmtCoord(flipV ? h - y : y)}`)
          .join(' ') + ' Z'
      );
    }
    return buildRectSvgPath(w, h, 0);
  }

  return widthPt !== undefined && heightPt !== undefined ? buildRectSvgPath(widthPt, heightPt, 0) : '';
}

/**
 * Resolves a `TSD.ImageArchive` (fields 11/13/12) or direct `TSP.DataReference`
 * against `graph.mediaById` into an IR `AssetEntry`.
 */
export function parseTsdImageDataRef(drawableBytes: Uint8Array, graph: IworkGraph): AssetEntry | undefined {
  const fields = decodeProtoFields(drawableBytes);
  const dataId =
    getRefId(fields, 11) ??
    getRefId(fields, 13) ??
    getRefId(fields, 12) ??
    getUint(fields, 1);
  if (dataId === undefined) return undefined;

  const media = graph.mediaById.get(dataId);
  if (media === undefined) return undefined;

  return {
    id: `iwork-media-${dataId}`,
    mimeType: media.mimeType,
    bytes: media.bytes,
    fileName: media.fileName,
  };
}

/**
 * Decodes a 16-byte little-endian IEEE 754-2008 Binary Integer Decimal (`Decimal128`)
 * used by Apple Numbers / Pages v5 `cell_storage_buffer`.
 */
function decodeDecimal128LE(bytes: Uint8Array, offset: number): string {
  if (offset + 16 > bytes.length) return '';
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 16);
  const lo = view.getBigUint64(0, true);
  const hi = view.getBigUint64(8, true);

  const negative = (hi >> 63n) !== 0n;
  const comb = (hi >> 61n) & 0x3n;

  let biasedExp: number;
  let coeff: bigint;

  if (comb === 0x3n) {
    const special = (hi >> 58n) & 0x1fn;
    if ((special & 0x1en) === 0x1en) return negative ? '-Infinity' : 'Infinity';
    if ((special & 0x1fn) === 0x1fn) return 'NaN';
    // Non-canonical combination (`11` + 14-bit exp + 111-bit payload > 10^34-1 -> 0 per IEEE 754-2008)
    return negative ? '-0' : '0';
  } else {
    biasedExp = Number((hi >> 49n) & 0x3fffn);
    const hiSig = hi & 0x1fff_ffff_ffffn;
    coeff = (hiSig << 64n) | lo;
  }

  if (coeff === 0n) return '0';
  const exp = biasedExp - 6176;
  let digits = coeff.toString(10);

  if (exp === 0) {
    return negative ? `-${digits}` : digits;
  }
  if (exp > 0) {
    // Trim trailing zeros only if needed? Keep exact integer expansion up to reasonable length
    if (exp <= 20) {
      return `${negative ? '-' : ''}${digits}${'0'.repeat(exp)}`;
    }
    return `${negative ? '-' : ''}${digits}e+${exp}`;
  }

  // Negative exponent: insert decimal point and strip redundant trailing fractional zeros
  const negExp = -exp;
  let formatted: string;
  if (digits.length <= negExp) {
    formatted = `0.${'0'.repeat(negExp - digits.length)}${digits}`;
  } else {
    const split = digits.length - negExp;
    formatted = `${digits.slice(0, split)}.${digits.slice(split)}`;
  }
  formatted = formatted.replace(/\.?0+$/, '');
  if (formatted === '' || formatted === '-0') return '0';
  return negative ? `-${formatted}` : formatted;
}

function formatAppleTimestamp(appleSeconds: number): string {
  if (!Number.isFinite(appleSeconds)) return '';
  const ms = (appleSeconds + APPLE_EPOCH_UNIX_OFFSET_SEC) * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function formatNumberClean(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return Object.is(value, -0) ? '0' : String(Number(value.toPrecision(15)));
}

function extractStorageText(storageObj: IwaArchiveObject | undefined): string {
  if (storageObj === undefined) return '';
  const msg = storageObj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TSWP_STORAGE) ?? storageObj.messages[0];
  if (msg === undefined) return '';
  const chunks: string[] = [];
  for (const f of getFields(msg.fields, 3)) {
    if (f.wireType === 2 && f.bytes !== undefined) {
      chunks.push(new TextDecoder('utf-8').decode(f.bytes));
    }
  }
  return chunks.join('');
}

function buildDataListLookups(
  bdsFields: readonly ProtoField[],
  graph: IworkGraph,
): {
  strings: Map<number, string>;
  richText: Map<number, string>;
} {
  const strings = new Map<number, string>();
  const richText = new Map<number, string>();

  const collectFromList = (listId: number | undefined): void => {
    if (listId === undefined) return;
    const listObj = graph.objects.get(listId);
    const msg = listObj?.messages[0];
    if (msg === undefined) return;

    for (const entryField of getFields(msg.fields, 3)) {
      if (entryField.wireType !== 2 || entryField.bytes === undefined) continue;
      const ef = decodeProtoFields(entryField.bytes);
      const key = getUint(ef, 1);
      if (key === undefined) continue;

      const strVal = getString(ef, 3);
      if (strVal !== undefined) {
        strings.set(key, strVal);
      }

      // RichText entry (`f9` = TSP.Reference -> `TST.RichTextPayloadArchive` -> `f1` -> `TSWP.StorageArchive`)
      const rtPayloadId = getRefId(ef, 9);
      if (rtPayloadId !== undefined) {
        const rtObj = graph.objects.get(rtPayloadId);
        const rtMsg = rtObj?.messages[0];
        if (rtMsg !== undefined) {
          const storageId = getRefId(rtMsg.fields, 1);
          const text = extractStorageText(storageId !== undefined ? graph.objects.get(storageId) : undefined);
          richText.set(key, text);
        }
      }
    }
  };

  collectFromList(getRefId(bdsFields, 4));
  collectFromList(getRefId(bdsFields, 17));
  collectFromList(getRefId(bdsFields, 22));

  return { strings, richText };
}

function decodeV5CellText(
  buf: Uint8Array,
  offset: number,
  strings: Map<number, string>,
  richText: Map<number, string>,
): string {
  if (offset + 12 > buf.length) return '';
  const cellType = buf[offset + 1]!;
  if (cellType === 0) return '';

  const view = new DataView(buf.buffer, buf.byteOffset + offset, buf.length - offset);
  const flags = view.getUint32(8, true);
  let pos = offset + 12;

  let decimalText: string | undefined;
  let doubleVal: number | undefined;
  let stringKey: number | undefined;
  let richTextKey: number | undefined;

  if ((flags & 0x0001) !== 0) {
    decimalText = decodeDecimal128LE(buf, pos);
    pos += 16;
  }
  if ((flags & 0x0002) !== 0) {
    if (pos + 8 <= buf.length) doubleVal = readFloat64(buf, pos);
    pos += 8;
  }
  if ((flags & 0x0004) !== 0) {
    if (pos + 8 <= buf.length && doubleVal === undefined) doubleVal = readFloat64(buf, pos);
    pos += 8;
  }
  if ((flags & 0x0008) !== 0) {
    if (pos + 4 <= buf.length) stringKey = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true);
    pos += 4;
  }
  if ((flags & 0x0010) !== 0) {
    if (pos + 4 <= buf.length) richTextKey = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true);
    pos += 4;
  }

  switch (cellType) {
    case 2:
      return decimalText ?? (doubleVal !== undefined ? formatNumberClean(doubleVal) : '');
    case 3:
      return stringKey !== undefined ? (strings.get(stringKey) ?? '') : '';
    case 5:
      return doubleVal !== undefined ? formatAppleTimestamp(doubleVal) : '';
    case 6:
      return doubleVal !== undefined ? (doubleVal !== 0 ? 'TRUE' : 'FALSE') : '';
    case 7:
      return doubleVal !== undefined ? `${formatNumberClean(doubleVal)}s` : '';
    case 8:
      return '#ERROR!';
    case 9:
      return richTextKey !== undefined ? (richText.get(richTextKey) ?? '') : '';
    default:
      return '';
  }
}

function decodePreBncCellText(
  buf: Uint8Array,
  offset: number,
  strings: Map<number, string>,
  richText: Map<number, string>,
): string {
  if (offset + 12 > buf.length) return '';
  const cellType = buf[offset + 1]!;
  if (cellType === 0) return '';

  const view = new DataView(buf.buffer, buf.byteOffset + offset, buf.length - offset);
  const flags = view.getUint32(4, true);
  let pos = offset + 12;

  // Optional 4-byte IDs preceding the value payload in v3/v4 binary layout
  if ((flags & 0x0080) !== 0) pos += 4; // cellStyleID
  if ((flags & 0x0002) !== 0) pos += 4; // textStyleID / extra ID
  if ((flags & 0x0004) !== 0) pos += 4; // format/style ID
  if ((flags & 0x0008) !== 0) pos += 4; // formulaID

  if (cellType === 3) {
    if ((flags & 0x0010) !== 0 && pos + 4 <= buf.length) {
      const stringKey = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true);
      return strings.get(stringKey) ?? '';
    }
    return '';
  }

  if (cellType === 9) {
    if ((flags & 0x0010) !== 0 && pos + 4 <= buf.length) {
      const rtKey = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true);
      return richText.get(rtKey) ?? '';
    }
    return '';
  }

  if (cellType === 2 || cellType === 5 || cellType === 6 || cellType === 7) {
    if (pos + 8 > buf.length) return '';
    const doubleVal = readFloat64(buf, pos);
    if (cellType === 2) return formatNumberClean(doubleVal);
    if (cellType === 5) return formatAppleTimestamp(doubleVal);
    if (cellType === 6) return doubleVal !== 0 ? 'TRUE' : 'FALSE';
    return `${formatNumberClean(doubleVal)}s`;
  }

  if (cellType === 8) return '#ERROR!';
  return '';
}

/**
 * Decodes a `TST.TableModelArchive` (or `TST.TableInfoArchive` wrapping it) plus its
 * `TST.Tile` and `TST.TableDataList` objects into a 2D row-major string grid.
 */
export function parseTstTable(tableModelObj: IwaArchiveObject, graph: IworkGraph): TstParsedTable {
  let modelObj = tableModelObj;
  const infoMsg = tableModelObj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TST_TABLE_INFO);
  if (infoMsg !== undefined) {
    const modelId = getRefId(infoMsg.fields, 2);
    const resolved = modelId !== undefined ? graph.objects.get(modelId) : undefined;
    if (resolved !== undefined) modelObj = resolved;
  }

  const msg = modelObj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TST_TABLE_MODEL) ?? modelObj.messages[0];
  if (msg === undefined) {
    return { rows: 0, columns: 0, headerRows: 0, headerColumns: 0, footerRows: 0, cells: [] };
  }

  const fields = msg.fields;
  const tableName = getString(fields, 8);
  const rows = getUint(fields, 6) ?? 0;
  const columns = getUint(fields, 7) ?? 0;
  const headerRows = getUint(fields, 9) ?? 0;
  const headerColumns = getUint(fields, 10) ?? 0;
  const footerRows = getUint(fields, 11) ?? 0;

  const cells: string[][] = Array.from({ length: rows }, () => Array.from({ length: columns }, () => ''));

  const bdsFields = getMessageFields(fields, 4);
  if (bdsFields === undefined) {
    return {
      ...(tableName !== undefined ? { tableName } : {}),
      rows,
      columns,
      headerRows,
      headerColumns,
      footerRows,
      cells,
    };
  }

  const { strings, richText } = buildDataListLookups(bdsFields, graph);
  const tilesStorageFields = getMessageFields(bdsFields, 3);
  const tileSize = (tilesStorageFields ? getUint(tilesStorageFields, 2) : undefined) ?? 256;

  if (tilesStorageFields !== undefined) {
    for (const tileRefEntry of getFields(tilesStorageFields, 1)) {
      if (tileRefEntry.wireType !== 2 || tileRefEntry.bytes === undefined) continue;
      const entryFields = decodeProtoFields(tileRefEntry.bytes);
      const tileBand = getUint(entryFields, 1) ?? 0;
      const tileRefBytes = entryFields.find((f) => f.fieldNumber === 2 && f.wireType === 2)?.bytes;
      const tileId = tileRefBytes ? decodeRefId(tileRefBytes) : undefined;
      if (tileId === undefined) continue;

      const tileObj = graph.objects.get(tileId);
      const tileMsg = tileObj?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TST_TILE) ?? tileObj?.messages[0];
      if (tileMsg === undefined) continue;

      for (const rowField of getFields(tileMsg.fields, 5)) {
        if (rowField.wireType !== 2 || rowField.bytes === undefined) continue;
        const rf = decodeProtoFields(rowField.bytes);
        const tileRowIndex = getUint(rf, 1);
        if (tileRowIndex === undefined) continue;
        const globalRow = tileBand * tileSize + tileRowIndex;
        if (globalRow < 0 || globalRow >= rows) continue;

        const v5Buf = rf.find((f) => f.fieldNumber === 6 && f.wireType === 2)?.bytes;
        const v5Offsets = rf.find((f) => f.fieldNumber === 7 && f.wireType === 2)?.bytes;
        const preBuf = rf.find((f) => f.fieldNumber === 3 && f.wireType === 2)?.bytes;
        const preOffsets = rf.find((f) => f.fieldNumber === 4 && f.wireType === 2)?.bytes;

        const useV5 = v5Buf !== undefined && v5Offsets !== undefined;
        const buf = useV5 ? v5Buf : preBuf;
        const offsets = useV5 ? v5Offsets : preOffsets;
        if (buf === undefined || offsets === undefined) continue;

        const offView = new DataView(offsets.buffer, offsets.byteOffset, offsets.byteLength);
        const maxCols = Math.min(columns, Math.floor(offsets.length / 2));
        for (let col = 0; col < maxCols; col++) {
          const cellOffset = offView.getUint16(col * 2, true);
          if (cellOffset === 0xffff || cellOffset >= buf.length) continue;
          const text = useV5
            ? decodeV5CellText(buf, cellOffset, strings, richText)
            : decodePreBncCellText(buf, cellOffset, strings, richText);
          cells[globalRow]![col] = text;
        }
      }
    }
  }

  return {
    ...(tableName !== undefined ? { tableName } : {}),
    rows,
    columns,
    headerRows,
    headerColumns,
    footerRows,
    cells,
  };
}
