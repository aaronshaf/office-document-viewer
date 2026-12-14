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
