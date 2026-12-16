import type { PdfPathOp, PdfRect } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { childElements, firstChild, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { XPS_TO_PT } from './parts.js';

export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0];

/**
 * Parses a 6-number XPS affine matrix string (`m11,m12,m21,m22,offsetX,offsetY`).
 */
export function parseOxpsMatrix(raw: string | undefined): Matrix | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed.toLowerCase() === 'identity') return IDENTITY_MATRIX;
  const parts = trimmed.split(/[\s,]+/).filter((s) => s !== '');
  if (parts.length !== 6) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isFinite(v)) return undefined;
    nums.push(v);
  }
  return [
    nums[0] as number,
    nums[1] as number,
    nums[2] as number,
    nums[3] as number,
    nums[4] as number,
    nums[5] as number,
  ];
}

/**
 * Concatenates row-vector affine transforms: `local` applied first, then `parent` (`p * local * parent`).
 */
export function multiplyOxpsMatrix(local: Matrix, parent: Matrix): Matrix {
  const [a11, a12, a21, a22, ax, ay] = local;
  const [b11, b12, b21, b22, bx, by] = parent;
  return [
    a11 * b11 + a12 * b21,
    a11 * b12 + a12 * b22,
    a21 * b11 + a22 * b21,
    a21 * b12 + a22 * b22,
    ax * b11 + ay * b21 + bx,
    ax * b12 + ay * b22 + by,
  ];
}

export function isSingularMatrix(m: Matrix): boolean {
  const det = m[0] * m[3] - m[1] * m[2];
  return !Number.isFinite(det) || Math.abs(det) < 1e-12;
}

export function transformPoint(x: number, y: number, m: Matrix): readonly [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

export function transformPointPt(x: number, y: number, m: Matrix, scale = XPS_TO_PT): readonly [number, number] {
  const [tx, ty] = transformPoint(x, y, m);
  return [tx * scale, ty * scale];
}

export function matrixScale(m: Matrix): { readonly sx: number; readonly sy: number } {
  return {
    sx: Math.hypot(m[0], m[1]),
    sy: Math.hypot(m[2], m[3]),
  };
}

export interface OxpsColor {
  readonly color: string;
  readonly alpha: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function linearScRgbToSrgbByte(linear: number): number {
  const c = clamp01(linear);
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(clamp01(srgb) * 255);
}

function rgbBytesToHex(r: number, g: number, b: number): string {
  const hex =
    ((r & 0xff) << 16) |
    ((g & 0xff) << 8) |
    (b & 0xff);
  return `#${hex.toString(16).padStart(6, '0')}`;
}

function parseNoExpFloat(token: string): number | undefined {
  const trimmed = token.trim();
  if (trimmed === '' || /[eE]/.test(trimmed)) return undefined;
  const v = Number(trimmed);
  return Number.isFinite(v) ? v : undefined;
}

/**
 * Parses an XPS/OpenXPS color string (`#RRGGBB`, `#AARRGGBB`, `sc#r,g,b`, `sc#a,r,g,b`,
 * or `ContextColor <profileUri> a,c0,c1,...`) into a safe `#rrggbb` hex string and `[0, 1]` alpha.
 */
export function parseOxpsColor(raw: string | undefined): OxpsColor | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 6 && /^[0-9a-fA-F]{6}$/.test(hex)) {
      const safe = sanitizeCssColor(`#${hex}`);
      return safe === undefined ? undefined : { color: safe, alpha: 1 };
    }
    if (hex.length === 8 && /^[0-9a-fA-F]{8}$/.test(hex)) {
      const aa = Number.parseInt(hex.slice(0, 2), 16);
      const safe = sanitizeCssColor(`#${hex.slice(2)}`);
      return safe === undefined ? undefined : { color: safe, alpha: clamp01(aa / 255) };
    }
    return undefined;
  }

  if (trimmed.toLowerCase().startsWith('sc#')) {
    const body = trimmed.slice(3).trim();
    const parts = body.split(',').map(parseNoExpFloat);
    if (parts.some((p) => p === undefined)) return undefined;
    if (parts.length === 3) {
      const [r, g, b] = parts as [number, number, number];
      return {
        color: rgbBytesToHex(linearScRgbToSrgbByte(r), linearScRgbToSrgbByte(g), linearScRgbToSrgbByte(b)),
        alpha: 1,
      };
    }
    if (parts.length === 4) {
      const [a, r, g, b] = parts as [number, number, number, number];
      return {
        color: rgbBytesToHex(linearScRgbToSrgbByte(r), linearScRgbToSrgbByte(g), linearScRgbToSrgbByte(b)),
        alpha: clamp01(a),
      };
    }
    return undefined;
  }

  if (/^ContextColor\s+/i.test(trimmed)) {
    const afterPrefix = trimmed.replace(/^ContextColor\s+/i, '');
    const ws = afterPrefix.search(/\s/);
    if (ws === -1) return undefined;
    const rest = afterPrefix.slice(ws + 1).trim();
    const parts = rest.split(',').map(parseNoExpFloat);
    if (parts.length < 2 || parts.some((p) => p === undefined)) return undefined;
    const nums = parts as number[];
    const alpha = clamp01(nums[0] as number);
    const channels = nums.slice(1);
    let r = 0;
    let g = 0;
    let b = 0;
    if (channels.length === 1) {
      const v = Math.round(clamp01(channels[0] as number) * 255);
      r = v;
      g = v;
      b = v;
    } else if (channels.length === 2) {
      r = Math.round(clamp01(channels[0] as number) * 255);
      g = Math.round(clamp01(channels[1] as number) * 255);
      b = 0;
    } else if (channels.length === 3) {
      r = Math.round(clamp01(channels[0] as number) * 255);
      g = Math.round(clamp01(channels[1] as number) * 255);
      b = Math.round(clamp01(channels[2] as number) * 255);
    } else {
      // 4-channel CMYK (or >=4 channel fallback)
      const c = clamp01(channels[0] as number);
      const m = clamp01(channels[1] as number);
      const y = clamp01(channels[2] as number);
      const k = clamp01(channels[3] as number);
      r = Math.round((1 - c) * (1 - k) * 255);
      g = Math.round((1 - m) * (1 - k) * 255);
      b = Math.round((1 - y) * (1 - k) * 255);
    }
    return { color: rgbBytesToHex(r, g, b), alpha };
  }

  return undefined;
}

export interface ParsedOxpsPathData {
  readonly d: string;
  readonly fillRule: 'evenodd' | 'nonzero';
  readonly bounds?: PdfRect;
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 10000) / 10000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Converts an SVG/XPS elliptical arc `(x1,y1) -> (x2,y2)` in local 96-DPI coordinates into
 * cubic Bézier segments `[cp1x, cp1y, cp2x, cp2y, ex, ey]` so arbitrary affine CTMs (rotation,
 * skew, reflection, non-uniform scaling) remain geometrically exact.
 */
function arcToCubicSegments(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  xAxisRotationDeg: number,
  largeArcFlag: boolean,
  sweepFlag: boolean,
  x2: number,
  y2: number,
): Array<readonly [number, number, number, number, number, number]> {
  if (x1 === x2 && y1 === y2) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx === 0 || ry === 0) {
    return [[x1, y1, x2, y2, x2, y2]];
  }
  const phi = (xAxisRotationDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1pSq - ry2 * x1pSq);
  const den = rx2 * y1pSq + ry2 * x1pSq;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * (den === 0 ? 0 : Math.sqrt(num / den));
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = len === 0 ? 1 : Math.max(-1, Math.min(1, dot / len));
    const ang = Math.acos(ratio);
    return ux * vy - uy * vx < 0 ? -ang : ang;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= 2 * Math.PI;
  if (sweepFlag && dTheta < 0) dTheta += 2 * Math.PI;

  const segCount = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segCount;
  const alpha = (4 / 3) * Math.tan(delta / 4);
  const segments: Array<readonly [number, number, number, number, number, number]> = [];

  for (let i = 0; i < segCount; i += 1) {
    const t1 = theta1 + i * delta;
    const t2 = t1 + delta;
    const cos1 = Math.cos(t1);
    const sin1 = Math.sin(t1);
    const cos2 = Math.cos(t2);
    const sin2 = Math.sin(t2);

    const p1x = cos1 - alpha * sin1;
    const p1y = sin1 + alpha * cos1;
    const p2x = cos2 + alpha * sin2;
    const p2y = sin2 - alpha * cos2;

    const mapPt = (px: number, py: number): readonly [number, number] => [
      cx + cosPhi * (rx * px) - sinPhi * (ry * py),
      cy + sinPhi * (rx * px) + cosPhi * (ry * py),
    ];

    const [c1x, c1y] = mapPt(p1x, p1y);
    const [c2x, c2y] = mapPt(p2x, p2y);
    const [ex, ey] = i === segCount - 1 ? [x2, y2] : mapPt(cos2, sin2);
    segments.push([c1x, c1y, c2x, c2y, ex, ey]);
  }
  return segments;
}

class BoundsTracker {
  minX = Infinity;
  minY = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;

  add(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < this.minX) this.minX = x;
    if (y < this.minY) this.minY = y;
    if (x > this.maxX) this.maxX = x;
    if (y > this.maxY) this.maxY = y;
  }

  toRect(): PdfRect | undefined {
    if (!Number.isFinite(this.minX)) return undefined;
    return { x0: this.minX, y0: this.minY, x1: this.maxX, y1: this.maxY };
  }
}

type PathToken = { readonly kind: 'cmd'; readonly cmd: string } | { readonly kind: 'num'; readonly num: number };

const CMD_CHARS = new Set('MmLlHhVvCcSsQqAaZz');

function tokenizePathData(raw: string): PathToken[] {
  const tokens: PathToken[] = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i] as string;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',') {
      i += 1;
      continue;
    }
    if (CMD_CHARS.has(ch)) {
      tokens.push({ kind: 'cmd', cmd: ch });
      i += 1;
      continue;
    }
    const start = i;
    if (ch === '+' || ch === '-') i += 1;
    let sawDigit = false;
    while (i < len && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) {
      sawDigit = true;
      i += 1;
    }
    if (i < len && raw[i] === '.') {
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) {
        sawDigit = true;
        i += 1;
      }
    }
    if (sawDigit && i < len && (raw[i] === 'e' || raw[i] === 'E')) {
      const expPos = i;
      i += 1;
      if (i < len && (raw[i] === '+' || raw[i] === '-')) i += 1;
      const expStart = i;
      while (i < len && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) i += 1;
      if (i === expStart) i = expPos;
    }
    if (!sawDigit || i === start) {
      i += 1;
      continue;
    }
    const num = Number(raw.slice(start, i));
    if (Number.isFinite(num)) tokens.push({ kind: 'num', num });
  }
  return tokens;
}

function isSimplePositiveUniformScale(m: Matrix): boolean {
  return m[1] === 0 && m[2] === 0 && m[0] > 0 && Math.abs(m[0] - m[3]) < 1e-6;
}

/**
 * Parses an XPS/OpenXPS abbreviated geometry string (ECMA-388 §11.2.3) into a top-down SVG path `d` string
 * in page points (`pt`), applying the active 96-DPI CTM (`matrix`) and scaling by `scaleToPt` (default `0.75`).
 */
export function parseOxpsPathData(
  raw: string,
  matrix: Matrix = IDENTITY_MATRIX,
  scaleToPt = XPS_TO_PT,
): ParsedOxpsPathData {
  let s = raw.trim();
  let fillRule: 'evenodd' | 'nonzero' = 'evenodd';
  if (/^F0(?=\s|$|[Mm])/i.test(s)) {
    fillRule = 'evenodd';
    s = s.slice(2).trimStart();
  } else if (/^F1(?=\s|$|[Mm])/i.test(s)) {
    fillRule = 'nonzero';
    s = s.slice(2).trimStart();
  }

  const tokens = tokenizePathData(s);
  const out: string[] = [];
  const bounds = new BoundsTracker();
  const simpleArc = isSimplePositiveUniformScale(matrix);

  const emitPt = (x: number, y: number): string => {
    const [px, py] = transformPointPt(x, y, matrix, scaleToPt);
    bounds.add(px, py);
    return `${fmtNum(px)} ${fmtNum(py)}`;
  };

  let idx = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCmd = '';
  let lastCpX = 0;
  let lastCpY = 0;
  let currentCmd = '';

  const hasMoreNumbers = (): boolean => idx < tokens.length && tokens[idx]?.kind === 'num';
  const nextNum = (): number | undefined => {
    const tok = tokens[idx];
    if (tok?.kind !== 'num') return undefined;
    idx += 1;
    return tok.num;
  };

  while (idx < tokens.length) {
    const tok = tokens[idx] as PathToken;
    if (tok.kind === 'cmd') {
      currentCmd = tok.cmd;
      idx += 1;
      if (currentCmd === 'Z' || currentCmd === 'z') {
        out.push('Z');
        cx = sx;
        cy = sy;
        lastCmd = currentCmd;
        currentCmd = '';
        continue;
      }
      if (!hasMoreNumbers()) continue;
    } else if (currentCmd === '') {
      idx += 1;
      continue;
    }

    const rel = currentCmd >= 'a' && currentCmd <= 'z';
    const upper = currentCmd.toUpperCase();

    if (upper === 'M') {
      const x0 = nextNum();
      const y0 = nextNum();
      if (x0 === undefined || y0 === undefined) break;
      cx = rel ? cx + x0 : x0;
      cy = rel ? cy + y0 : y0;
      sx = cx;
      sy = cy;
      out.push(`M ${emitPt(cx, cy)}`);
      lastCmd = currentCmd;
      // Subsequent coordinate pairs after M/m are implicit L/l per ECMA-388 §11.2.3
      currentCmd = rel ? 'l' : 'L';
    } else if (upper === 'L') {
      const x0 = nextNum();
      const y0 = nextNum();
      if (x0 === undefined || y0 === undefined) break;
      cx = rel ? cx + x0 : x0;
      cy = rel ? cy + y0 : y0;
      out.push(`L ${emitPt(cx, cy)}`);
      lastCmd = currentCmd;
    } else if (upper === 'H') {
      const x0 = nextNum();
      if (x0 === undefined) break;
      cx = rel ? cx + x0 : x0;
      out.push(`L ${emitPt(cx, cy)}`);
      lastCmd = currentCmd;
    } else if (upper === 'V') {
      const y0 = nextNum();
      if (y0 === undefined) break;
      cy = rel ? cy + y0 : y0;
      out.push(`L ${emitPt(cx, cy)}`);
      lastCmd = currentCmd;
    } else if (upper === 'C') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined || x3 === undefined || y3 === undefined) {
        break;
      }
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      const ax3 = rel ? cx + x3 : x3;
      const ay3 = rel ? cy + y3 : y3;
      out.push(`C ${emitPt(ax1, ay1)} ${emitPt(ax2, ay2)} ${emitPt(ax3, ay3)}`);
      lastCpX = ax2;
      lastCpY = ay2;
      cx = ax3;
      cy = ay3;
      lastCmd = currentCmd;
    } else if (upper === 'S') {
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x2 === undefined || y2 === undefined || x3 === undefined || y3 === undefined) break;
      const prevUpper = lastCmd.toUpperCase();
      const ax1 = prevUpper === 'C' || prevUpper === 'S' ? 2 * cx - lastCpX : cx;
      const ay1 = prevUpper === 'C' || prevUpper === 'S' ? 2 * cy - lastCpY : cy;
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      const ax3 = rel ? cx + x3 : x3;
      const ay3 = rel ? cy + y3 : y3;
      out.push(`C ${emitPt(ax1, ay1)} ${emitPt(ax2, ay2)} ${emitPt(ax3, ay3)}`);
      lastCpX = ax2;
      lastCpY = ay2;
      cx = ax3;
      cy = ay3;
      lastCmd = currentCmd;
    } else if (upper === 'Q') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) break;
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      out.push(`Q ${emitPt(ax1, ay1)} ${emitPt(ax2, ay2)}`);
      cx = ax2;
      cy = ay2;
      lastCmd = currentCmd;
    } else if (upper === 'A') {
      const xr = nextNum();
      const yr = nextNum();
      const rot = nextNum();
      const fArc = nextNum();
      const fSweep = nextNum();
      const ex = nextNum();
      const ey = nextNum();
      if (
        xr === undefined ||
        yr === undefined ||
        rot === undefined ||
        fArc === undefined ||
        fSweep === undefined ||
        ex === undefined ||
        ey === undefined
      ) {
        break;
      }
      const ax = rel ? cx + ex : ex;
      const ay = rel ? cy + ey : ey;
      const largeArc = fArc !== 0;
      const sweep = fSweep !== 0;
      if (simpleArc) {
        const s = matrix[0] * scaleToPt;
        out.push(`A ${fmtNum(Math.abs(xr) * s)} ${fmtNum(Math.abs(yr) * s)} ${fmtNum(rot)} ${largeArc ? 1 : 0} ${sweep ? 1 : 0} ${emitPt(ax, ay)}`);
      } else {
        const cubics = arcToCubicSegments(cx, cy, xr, yr, rot, largeArc, sweep, ax, ay);
        for (const [c1x, c1y, c2x, c2y, segX, segY] of cubics) {
          out.push(`C ${emitPt(c1x, c1y)} ${emitPt(c2x, c2y)} ${emitPt(segX, segY)}`);
        }
      }
      cx = ax;
      cy = ay;
      lastCmd = currentCmd;
    } else {
      break;
    }
  }

  const rect = bounds.toRect();
  return {
    d: out.join(' '),
    fillRule,
    ...(rect !== undefined ? { bounds: rect } : {}),
  };
}

function parsePointPair(raw: string | undefined): readonly [number, number] | undefined {
  if (raw === undefined) return undefined;
  const nums = raw.trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
  if (nums.length !== 2 || !Number.isFinite(nums[0]) || !Number.isFinite(nums[1])) return undefined;
  return [nums[0] as number, nums[1] as number];
}

function parsePointsList(raw: string | undefined): Array<readonly [number, number]> {
  if (raw === undefined) return [];
  const nums = raw.trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
  const pts: Array<readonly [number, number]> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = nums[i] as number;
    const y = nums[i + 1] as number;
    if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
  }
  return pts;
}

/**
 * Parses a verbose XML `<PathGeometry>` tree (ECMA-388 §11.2.1) into `ParsedOxpsPathData`.
 */
export function parseOxpsPathGeometryElement(
  geomEl: XmlElement,
  parentMatrix: Matrix,
  scaleToPt = XPS_TO_PT,
  resolveMatrixElement?: (el: XmlElement) => Matrix | undefined,
): ParsedOxpsPathData {
  const fillRuleAttr = getAttrLocal(geomEl, 'FillRule');
  const fillRule: 'evenodd' | 'nonzero' = fillRuleAttr === 'NonZero' ? 'nonzero' : 'evenodd';

  let localMatrix: Matrix | undefined = parseOxpsMatrix(getAttrLocal(geomEl, 'Transform'));
  if (localMatrix === undefined) {
    const tfProp = firstChild(geomEl, undefined, 'PathGeometry.Transform');
    const tfChild = tfProp !== undefined ? childElements(tfProp)[0] : undefined;
    if (tfChild !== undefined) {
      localMatrix = resolveMatrixElement?.(tfChild) ?? parseOxpsMatrix(getAttrLocal(tfChild, 'Matrix'));
    }
  }
  const effectiveMatrix =
    localMatrix !== undefined ? multiplyOxpsMatrix(localMatrix, parentMatrix) : parentMatrix;

  if (isSingularMatrix(effectiveMatrix)) {
    return { d: '', fillRule };
  }

  const figuresAttr = getAttrLocal(geomEl, 'Figures');
  if (figuresAttr !== undefined && figuresAttr.trim() !== '') {
    const parsed = parseOxpsPathData(figuresAttr, effectiveMatrix, scaleToPt);
    return {
      d: parsed.d,
      fillRule,
      ...(parsed.bounds !== undefined ? { bounds: parsed.bounds } : {}),
    };
  }

  const figContainer = firstChild(geomEl, undefined, 'PathGeometry.Figures') ?? geomEl;
  const figureEls = childElements(figContainer, undefined, 'PathFigure');
  const out: string[] = [];
  const bounds = new BoundsTracker();
  const simpleArc = isSimplePositiveUniformScale(effectiveMatrix);

  const emitPt = (x: number, y: number): string => {
    const [px, py] = transformPointPt(x, y, effectiveMatrix, scaleToPt);
    bounds.add(px, py);
    return `${fmtNum(px)} ${fmtNum(py)}`;
  };

  for (const fig of figureEls) {
    const startPt = parsePointPair(getAttrLocal(fig, 'StartPoint')) ?? [0, 0];
    let cx = startPt[0];
    let cy = startPt[1];
    out.push(`M ${emitPt(cx, cy)}`);

    const segContainer = firstChild(fig, undefined, 'PathFigure.Segments') ?? fig;
    for (const seg of childElements(segContainer)) {
      if (seg.localName === 'PathFigure.Segments') continue;
      if (seg.localName === 'PolyLineSegment') {
        const pts = parsePointsList(getAttrLocal(seg, 'Points'));
        for (const [px, py] of pts) {
          out.push(`L ${emitPt(px, py)}`);
          cx = px;
          cy = py;
        }
      } else if (seg.localName === 'PolyBezierSegment') {
        const pts = parsePointsList(getAttrLocal(seg, 'Points'));
        for (let i = 0; i + 2 < pts.length; i += 3) {
          const p1 = pts[i] as readonly [number, number];
          const p2 = pts[i + 1] as readonly [number, number];
          const p3 = pts[i + 2] as readonly [number, number];
          out.push(`C ${emitPt(p1[0], p1[1])} ${emitPt(p2[0], p2[1])} ${emitPt(p3[0], p3[1])}`);
          cx = p3[0];
          cy = p3[1];
        }
      } else if (seg.localName === 'PolyQuadraticBezierSegment') {
        const pts = parsePointsList(getAttrLocal(seg, 'Points'));
        for (let i = 0; i + 1 < pts.length; i += 2) {
          const p1 = pts[i] as readonly [number, number];
          const p2 = pts[i + 1] as readonly [number, number];
          out.push(`Q ${emitPt(p1[0], p1[1])} ${emitPt(p2[0], p2[1])}`);
          cx = p2[0];
          cy = p2[1];
        }
      } else if (seg.localName === 'ArcSegment') {
        const size = parsePointPair(getAttrLocal(seg, 'Size')) ?? [0, 0];
        const rot = Number(getAttrLocal(seg, 'RotationAngle') ?? '0') || 0;
        const largeArc = getAttrLocal(seg, 'IsLargeArc')?.toLowerCase() === 'true';
        const sweep = getAttrLocal(seg, 'SweepDirection') === 'Clockwise';
        const pt = parsePointPair(getAttrLocal(seg, 'Point')) ?? [cx, cy];
        if (simpleArc) {
          const s = effectiveMatrix[0] * scaleToPt;
          out.push(
            `A ${fmtNum(Math.abs(size[0]) * s)} ${fmtNum(Math.abs(size[1]) * s)} ${fmtNum(rot)} ${largeArc ? 1 : 0} ${sweep ? 1 : 0} ${emitPt(pt[0], pt[1])}`,
          );
        } else {
          const cubics = arcToCubicSegments(cx, cy, size[0], size[1], rot, largeArc, sweep, pt[0], pt[1]);
          for (const [c1x, c1y, c2x, c2y, ex, ey] of cubics) {
            out.push(`C ${emitPt(c1x, c1y)} ${emitPt(c2x, c2y)} ${emitPt(ex, ey)}`);
          }
        }
        cx = pt[0];
        cy = pt[1];
      }
    }

    if (getAttrLocal(fig, 'IsClosed')?.toLowerCase() === 'true') {
      out.push('Z');
    }
  }

  const rect = bounds.toRect();
  return {
    d: out.join(' '),
    fillRule,
    ...(rect !== undefined ? { bounds: rect } : {}),
  };
}

export interface OxpsStrokeProps {
  readonly strokeWidthPt: number;
  readonly lineCap?: PdfPathOp['lineCap'];
  readonly lineJoin?: PdfPathOp['lineJoin'];
  readonly miterLimit?: number;
  readonly dashArray?: readonly number[];
}

function mapLineCap(raw: string | undefined): PdfPathOp['lineCap'] | undefined {
  switch (raw) {
    case 'Round':
      return 'round';
    case 'Square':
      return 'square';
    case 'Flat':
    case 'Triangle':
      return 'butt';
    default:
      return undefined;
  }
}

function mapLineJoin(raw: string | undefined): PdfPathOp['lineJoin'] | undefined {
  switch (raw) {
    case 'Round':
      return 'round';
    case 'Bevel':
      return 'bevel';
    case 'Miter':
      return 'miter';
    default:
      return undefined;
  }
}

/**
 * Parses `Path` stroke geometry properties (`StrokeThickness`, `StrokeDashArray`,
 * `StrokeLineJoin`, `StrokeStartLineCap`/`StrokeEndLineCap`, `StrokeMiterLimit`).
 */
export function parseOxpsStrokeProps(el: XmlElement, ctm: Matrix): OxpsStrokeProps {
  const thicknessAttr = getAttrLocal(el, 'StrokeThickness');
  const thicknessXps = thicknessAttr === undefined ? 1.0 : Number(thicknessAttr);
  const { sx, sy } = matrixScale(ctm);
  const scale = sx > 0 && sy > 0 ? Math.sqrt(sx * sy) : Math.max(sx, sy);
  const strokeWidthPt =
    Number.isFinite(thicknessXps) && thicknessXps > 0 ? thicknessXps * scale * XPS_TO_PT : 0;

  const capRaw = getAttrLocal(el, 'StrokeStartLineCap') ?? getAttrLocal(el, 'StrokeEndLineCap');
  const lineCap = mapLineCap(capRaw);
  const lineJoin = mapLineJoin(getAttrLocal(el, 'StrokeLineJoin'));

  const miterRaw = getAttrLocal(el, 'StrokeMiterLimit');
  const miterVal = miterRaw === undefined ? undefined : Number(miterRaw);
  const miterLimit = miterVal !== undefined && Number.isFinite(miterVal) && miterVal >= 1 ? miterVal : undefined;

  let dashArray: number[] | undefined;
  const dashRaw = getAttrLocal(el, 'StrokeDashArray');
  if (dashRaw !== undefined && dashRaw.trim() !== '' && strokeWidthPt > 0) {
    const vals = dashRaw
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter((v) => Number.isFinite(v) && v >= 0);
    if (vals.length > 0) {
      const scaled = vals.map((v) => v * strokeWidthPt);
      dashArray = scaled.length % 2 === 1 ? [...scaled, ...scaled] : scaled;
    }
  }

  return {
    strokeWidthPt,
    ...(lineCap !== undefined ? { lineCap } : {}),
    ...(lineJoin !== undefined ? { lineJoin } : {}),
    ...(miterLimit !== undefined ? { miterLimit } : {}),
    ...(dashArray !== undefined ? { dashArray } : {}),
  };
}
