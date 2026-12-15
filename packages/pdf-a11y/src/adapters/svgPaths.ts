import type { PdfA11yBBox, PdfA11yRuleOrRect } from '../types.js';

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function bboxOf(xs: readonly number[], ys: readonly number[]): PdfA11yBBox {
  return {
    x0: r3(Math.min(...xs)),
    y0: r3(Math.min(...ys)),
    x1: r3(Math.max(...xs)),
    y1: r3(Math.max(...ys)),
  };
}

interface Subpath {
  readonly closed: boolean;
  readonly xs: number[];
  readonly ys: number[];
  readonly hasCurve: boolean;
}

function tokenizePath(d: string): Array<{ kind: 'cmd'; v: string } | { kind: 'num'; v: number }> {
  const out: Array<{ kind: 'cmd'; v: string } | { kind: 'num'; v: number }> = [];
  const re = /([MmLlHhVvCcZz])|([-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(d)) !== null) {
    if (m[1] !== undefined) out.push({ kind: 'cmd', v: m[1] });
    else if (m[2] !== undefined) out.push({ kind: 'num', v: Number(m[2]) });
  }
  return out;
}

function parseSubpaths(d: string): Subpath[] {
  const tokens = tokenizePath(d);
  const subpaths: Subpath[] = [];
  let xs: number[] = [];
  let ys: number[] = [];
  let closed = false;
  let hasCurve = false;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let cmd = '';
  let i = 0;

  const flush = (): void => {
    if (xs.length >= 2) subpaths.push({ closed, xs: [...xs], ys: [...ys], hasCurve });
    xs = [];
    ys = [];
    closed = false;
    hasCurve = false;
  };

  const read = (): number | undefined => {
    const t = tokens[i];
    if (t?.kind !== 'num') return undefined;
    i += 1;
    return t.v;
  };

  while (i < tokens.length) {
    const t = tokens[i];
    if (t?.kind === 'cmd') {
      const nextUpper = t.v.toUpperCase();
      if (nextUpper === 'M' && xs.length > 0) flush();
      cmd = t.v;
      i += 1;
      const upper = cmd.toUpperCase();
      const rel = cmd !== upper;
      if (upper === 'M') {
        const x = read();
        const y = read();
        if (x === undefined || y === undefined) break;
        cx = rel ? cx + x : x;
        cy = rel ? cy + y : y;
        sx = cx;
        sy = cy;
        xs.push(cx);
        ys.push(cy);
        while (tokens[i]?.kind === 'num') {
          const lx = read();
          const ly = read();
          if (lx === undefined || ly === undefined) break;
          cx = rel ? cx + lx : lx;
          cy = rel ? cy + ly : ly;
          xs.push(cx);
          ys.push(cy);
        }
      } else if (upper === 'L') {
        while (tokens[i]?.kind === 'num') {
          const x = read();
          const y = read();
          if (x === undefined || y === undefined) break;
          cx = rel ? cx + x : x;
          cy = rel ? cy + y : y;
          xs.push(cx);
          ys.push(cy);
        }
      } else if (upper === 'H') {
        while (tokens[i]?.kind === 'num') {
          const x = read();
          if (x === undefined) break;
          cx = rel ? cx + x : x;
          xs.push(cx);
          ys.push(cy);
        }
      } else if (upper === 'V') {
        while (tokens[i]?.kind === 'num') {
          const y = read();
          if (y === undefined) break;
          cy = rel ? cy + y : y;
          xs.push(cx);
          ys.push(cy);
        }
      } else if (upper === 'C') {
        while (tokens[i]?.kind === 'num') {
          const x1 = read();
          const y1 = read();
          const x2 = read();
          const y2 = read();
          const x = read();
          const y = read();
          if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined || x === undefined || y === undefined) break;
          hasCurve = true;
          const ax1 = rel ? cx + x1 : x1;
          const ay1 = rel ? cy + y1 : y1;
          const ax2 = rel ? cx + x2 : x2;
          const ay2 = rel ? cy + y2 : y2;
          cx = rel ? cx + x : x;
          cy = rel ? cy + y : y;
          xs.push(ax1, ax2, cx);
          ys.push(ay1, ay2, cy);
        }
      } else if (upper === 'Z') {
        closed = true;
        cx = sx;
        cy = sy;
        flush();
      }
      continue;
    }
    i += 1;
  }
  if (xs.length > 0) flush();
  return subpaths;
}

function isAxisAlignedRect(sp: Subpath): boolean {
  if (sp.hasCurve || sp.xs.length < 4) return false;
  const { x0, y0, x1, y1 } = bboxOf(sp.xs, sp.ys);
  for (let i = 0; i < sp.xs.length; i += 1) {
    const x = sp.xs[i] as number;
    const y = sp.ys[i] as number;
    if (Math.abs(x - x0) > 1e-2 && Math.abs(x - x1) > 1e-2) return false;
    if (Math.abs(y - y0) > 1e-2 && Math.abs(y - y1) > 1e-2) return false;
  }
  return true;
}

function classifySubpath(
  sp: Subpath,
  opts: { readonly filled?: boolean; readonly strokeWidthPt?: number; readonly shaded?: boolean },
): PdfA11yRuleOrRect {
  const bbox = bboxOf(sp.xs, sp.ys);
  const w = bbox.x1 - bbox.x0;
  const h = bbox.y1 - bbox.y0;
  const base = {
    bbox,
    ...(opts.strokeWidthPt !== undefined ? { strokeWidthPt: opts.strokeWidthPt } : {}),
    ...(opts.filled === true ? { filled: true } : {}),
    ...(opts.shaded === true ? { shaded: true } : {}),
  };

  if (isAxisAlignedRect(sp) && sp.closed) {
    return { kind: 'rect', ...base };
  }

  const filled = opts.filled === true;
  if (h <= 3 && w >= 18 && (filled || (opts.strokeWidthPt ?? 0) > 0)) {
    return { kind: 'h-line', ...base };
  }
  if (w <= 3 && h >= 10 && (filled || (opts.strokeWidthPt ?? 0) > 0)) {
    return { kind: 'v-line', ...base };
  }
  if (!sp.hasCurve && sp.xs.length === 2 && sp.ys.length === 2) {
    const dx = Math.abs(sp.xs[1]! - sp.xs[0]!);
    const dy = Math.abs(sp.ys[1]! - sp.ys[0]!);
    if (dy <= 3 && dx >= 18) return { kind: 'h-line', ...base };
    if (dx <= 3 && dy >= 10) return { kind: 'v-line', ...base };
  }

  return { kind: 'curve-bbox', ...base };
}

/** Converts an SVG path `d` into normalized vector primitives for table/grid inference. */
export function svgPathToPrimitives(
  d: string,
  opts: { readonly filled?: boolean; readonly strokeWidthPt?: number; readonly shaded?: boolean } = {},
): readonly PdfA11yRuleOrRect[] {
  const trimmed = d.trim();
  if (trimmed === '') return [];
  return parseSubpaths(trimmed).map((sp) => classifySubpath(sp, opts));
}