import type { BorderEdge } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';

const LENGTH_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(pt|in|cm|mm|px|pc)?\s*$/i;

const PT_PER_UNIT: Readonly<Record<string, number>> = {
  pt: 1,
  in: 72,
  cm: 72 / 2.54,
  mm: 72 / 25.4,
  px: 0.75,
  pc: 12,
};

/** Parses an ODF length (`pt`, `in`, `cm`, `mm`, `px`, `pc`; a bare number is points) into points. */
export function parseOdfLengthPt(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const m = LENGTH_RE.exec(val);
  if (m === null) return undefined;
  const n = Number.parseFloat(m[1] as string);
  if (!Number.isFinite(n)) return undefined;
  const factor = PT_PER_UNIT[(m[2] ?? 'pt').toLowerCase()] as number;
  return n * factor;
}

/** Parses a percentage like `120%` into a ratio (`1.2`). */
export function parseOdfPercent(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*%\s*$/.exec(val);
  if (m === null) return undefined;
  const n = Number.parseFloat(m[1] as string);
  return Number.isFinite(n) ? n / 100 : undefined;
}

const ANGLE_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(deg|grad|rad)?\s*$/i;

/**
 * Parses an ODF angle (`deg`, `grad`, `rad`, or bare tenths-of-a-degree integer/number per
 * legacy `draw:angle`, e.g. `450` -> `45`) into degrees.
 */
export function parseOdfAngleDeg(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = ANGLE_RE.exec(raw);
  if (m === null) return undefined;
  const n = Number.parseFloat(m[1] as string);
  if (!Number.isFinite(n)) return undefined;
  const unit = m[2]?.toLowerCase();
  if (unit === 'deg') return n;
  if (unit === 'grad') return n * 0.9;
  if (unit === 'rad') return (n * 180) / Math.PI;
  return n / 10;
}

const BORDER_STYLES: Readonly<Record<string, BorderEdge['style']>> = {
  none: 'none',
  hidden: 'none',
  solid: 'single',
  double: 'double',
  dotted: 'dotted',
  dashed: 'dashed',
  groove: 'single',
  ridge: 'single',
  inset: 'single',
  outset: 'single',
};

/**
 * Parses a CSS-like ODF border (`"0.5pt solid #000000"`, `"none"`). Returns `undefined` when
 * the value is absent or unintelligible.
 */
export function parseOdfBorder(val: string | undefined): BorderEdge | undefined {
  if (val === undefined) return undefined;
  const tokens = val.trim().split(/\s+/).filter((t) => t !== '');
  if (tokens.length === 0) return undefined;
  let widthPt: number | undefined;
  let style: BorderEdge['style'] | undefined;
  let color: string | undefined;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const mapped = BORDER_STYLES[lower];
    if (mapped !== undefined) {
      style = mapped;
      continue;
    }
    const len = parseOdfLengthPt(token);
    if (len !== undefined) {
      widthPt = len;
      continue;
    }
    const c = sanitizeCssColor(token);
    if (c !== undefined) color = c;
  }
  if (style === undefined) {
    if (widthPt === undefined && color === undefined) return undefined;
    style = 'single';
  }
  if (style === 'none') return { style: 'none', widthPt: 0 };
  const width = widthPt ?? 0.75;
  if (style === 'single' && width >= 3) {
    return { style: 'thick', widthPt: width, ...(color !== undefined ? { color } : {}) };
  }
  return { style, widthPt: width, ...(color !== undefined ? { color } : {}) };
}

const STAR_WEIGHT_RE = /^\s*(\d+\.?\d*|\.\d+)\*\s*$/;

/**
 * Allocates `N*` proportional shares (`style:rel-column-width="2*"`): each share is `N / sum(weights)`, so the shares
 * sum to 1. Returns `undefined` when the list is empty, any entry is missing or not a star value, or the weights sum to 0.
 */
export function parseOdfStarWeights(raws: readonly (string | undefined)[]): number[] | undefined {
  if (raws.length === 0) return undefined;
  const weights: number[] = [];
  for (const raw of raws) {
    if (raw === undefined) return undefined;
    const m = STAR_WEIGHT_RE.exec(raw);
    if (m === null) return undefined;
    const n = Number.parseFloat(m[1] as string);
    if (!Number.isFinite(n)) return undefined;
    weights.push(n);
  }
  const sum = weights.reduce((acc, w) => acc + w, 0);
  if (!(sum > 0)) return undefined;
  return weights.map((w) => w / sum);
}

export interface RasterPixelSize {
  readonly width: number;
  readonly height: number;
  /** JFIF density or PNG `pHYs` converted to dots per inch; omitted when the payload has no absolute density. */
  readonly dpiX?: number;
  readonly dpiY?: number;
}

/**
 * Reads the intrinsic pixel size of PNG / JPEG / GIF payloads. Used when ODF
 * `draw:fill-image-width` / `height` is 0 (original image size, ODF 1.3 §19.166).
 * Absolute density comes from JPEG JFIF (APP0) or PNG `pHYs`; otherwise CSS `px`
 * at 96 dpi (`0.75pt` per pixel), matching `parseOdfLengthPt('1px')`.
 */
export function rasterPixelSize(bytes: Uint8Array): RasterPixelSize | undefined {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const width = readU32be(bytes, 16);
    const height = readU32be(bytes, 20);
    if (!(width > 0 && height > 0)) return undefined;
    const dpi = pngPhysDpi(bytes);
    return dpi !== undefined ? { width, height, dpiX: dpi.dpiX, dpiY: dpi.dpiY } : { width, height };
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const width = bytes[6]! | (bytes[7]! << 8);
    const height = bytes[8]! | (bytes[9]! << 8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    let dpiX: number | undefined;
    let dpiY: number | undefined;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1]!;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
      if (len < 2) break;
      if (marker === 0xe0 && dpiX === undefined) {
        const jfif = jfifDpi(bytes, i + 4, len - 2);
        if (jfif !== undefined) {
          dpiX = jfif.dpiX;
          dpiY = jfif.dpiY;
        }
      }
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        const width = (bytes[i + 7]! << 8) | bytes[i + 8]!;
        if (!(width > 0 && height > 0)) return undefined;
        return dpiX !== undefined && dpiY !== undefined
          ? { width, height, dpiX, dpiY }
          : { width, height };
      }
      i += 2 + len;
    }
  }
  return undefined;
}

function jfifDpi(bytes: Uint8Array, offset: number, payloadLen: number): { dpiX: number; dpiY: number } | undefined {
  if (payloadLen < 12) return undefined;
  if (
    bytes[offset] !== 0x4a ||
    bytes[offset + 1] !== 0x46 ||
    bytes[offset + 2] !== 0x49 ||
    bytes[offset + 3] !== 0x46 ||
    bytes[offset + 4] !== 0
  ) {
    return undefined;
  }
  const units = bytes[offset + 7]!;
  const x = (bytes[offset + 8]! << 8) | bytes[offset + 9]!;
  const y = (bytes[offset + 10]! << 8) | bytes[offset + 11]!;
  if (!(x > 0 && y > 0)) return undefined;
  if (units === 1) return { dpiX: x, dpiY: y };
  if (units === 2) return { dpiX: x * 2.54, dpiY: y * 2.54 };
  return undefined;
}

function pngPhysDpi(bytes: Uint8Array): { dpiX: number; dpiY: number } | undefined {
  let i = 8;
  while (i + 12 <= bytes.length) {
    const len = readU32be(bytes, i);
    if (i + 12 + len > bytes.length) break;
    const type = String.fromCharCode(bytes[i + 4]!, bytes[i + 5]!, bytes[i + 6]!, bytes[i + 7]!);
    if (type === 'pHYs' && len >= 9) {
      const ppx = readU32be(bytes, i + 8);
      const ppy = readU32be(bytes, i + 12);
      const unit = bytes[i + 16]!;
      if (unit === 1 && ppx > 0 && ppy > 0) {
        return { dpiX: ppx * 0.0254, dpiY: ppy * 0.0254 };
      }
      return undefined;
    }
    if (type === 'IEND') break;
    i += 12 + len;
  }
  return undefined;
}

function readU32be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}
