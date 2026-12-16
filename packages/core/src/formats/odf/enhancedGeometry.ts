/**
 * ODF 1.3 enhanced-geometry helpers.
 *
 * - §19.145 `svg:viewBox`: a missing, malformed, or non-positive box is `0 0 21600 21600`.
 * - §19.171 `draw:formula`: bounded pure evaluation of `if`, modifiers, and `?name` chains.
 * - §19.145 `draw:enhanced-path`: extended commands expanded to an SVG `d` string.
 * - §19.222 `draw:text-areas`: the first `left top right bottom` quad as text insets.
 */

export interface OdfViewBox {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

/** ODF 1.3 §19.145 default when `svg:viewBox` is omitted. */
export const ODF_DEFAULT_VIEWBOX: OdfViewBox = { minX: 0, minY: 0, width: 21600, height: 21600 };

export interface OdfEquationEnv {
  readonly modifiers?: readonly number[];
  /** Already-evaluated `draw:equation` results, addressed as `?name`. */
  readonly equations?: Readonly<Record<string, number>>;
  readonly left?: number;
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly width?: number;
  readonly height?: number;
  readonly xstretch?: number;
  readonly ystretch?: number;
  readonly hasstroke?: number;
  readonly hasfill?: number;
  readonly logwidth?: number;
  readonly logheight?: number;
  readonly pi?: number;
}

export interface OdfEquationDef {
  readonly name: string;
  readonly formula: string;
}

export interface OdfPathEnv {
  readonly modifiers?: readonly number[];
  readonly equations?: Readonly<Record<string, number>>;
}

const MAX_FORMULA_CHARS = 8000;
const MAX_PARSE_DEPTH = 64;
const MAX_EQUATION_DEPTH = 32;
const MAX_EQUATIONS = 1024;
const MAX_PATH_TOKENS = 4000;
const QUADRANT_KAPPA = 0.5522847498307936;

const PATH_COMMANDS: ReadonlySet<string> = new Set([
  'M', 'L', 'C', 'Q', 'Z', 'N', 'F', 'S', 'T', 'U', 'A', 'B', 'W', 'V', 'X', 'Y',
]);

/**
 * ODF 1.3 §19.145. Absent, malformed, or non-positive width/height becomes
 * `{ minX: 0, minY: 0, width: 21600, height: 21600 }`.
 */
export function resolveOdfViewBox(rawViewBox: string | undefined): OdfViewBox {
  if (rawViewBox === undefined || rawViewBox.trim() === '') return ODF_DEFAULT_VIEWBOX;
  const parts = rawViewBox.trim().split(/[\s,]+/).map((part) => Number(part));
  if (parts.length < 4) return ODF_DEFAULT_VIEWBOX;
  const minX = parts[0];
  const minY = parts[1];
  const width = parts[2];
  const height = parts[3];
  if (
    minX === undefined || minY === undefined || width === undefined || height === undefined ||
    !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(width) || !Number.isFinite(height) ||
    width <= 0 || height <= 0
  ) {
    return ODF_DEFAULT_VIEWBOX;
  }
  return { minX, minY, width, height };
}

/** True when `raw` is a usable `minX minY width height` box (width and height positive). */
export function isExplicitOdfViewBox(rawViewBox: string | undefined): boolean {
  if (rawViewBox === undefined || rawViewBox.trim() === '') return false;
  const resolved = resolveOdfViewBox(rawViewBox);
  if (resolved.width <= 0 || resolved.height <= 0) return false;
  const parts = rawViewBox.trim().split(/[\s,]+/);
  if (parts.length < 4) return false;
  const width = Number(parts[2]);
  const height = Number(parts[3]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

export function parseOdfModifiers(raw: string | undefined): number[] {
  if (raw === undefined || raw.trim() === '') return [];
  const out: number[] = [];
  for (const part of raw.trim().split(/\s+/)) {
    const n = Number(part);
    out.push(Number.isFinite(n) ? n : 0);
    if (out.length >= 256) break;
  }
  return out;
}

function finiteOrZero(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function log10OrZero(n: number): number {
  return n > 0 && Number.isFinite(n) ? Math.log10(n) : 0;
}

function builtinValues(env: OdfEquationEnv): Readonly<Record<string, number>> {
  const left = env.left ?? 0;
  const top = env.top ?? 0;
  const width = env.width ?? ODF_DEFAULT_VIEWBOX.width;
  const height = env.height ?? ODF_DEFAULT_VIEWBOX.height;
  return {
    left,
    top,
    right: env.right ?? left + width,
    bottom: env.bottom ?? top + height,
    width,
    height,
    xstretch: env.xstretch ?? 0,
    ystretch: env.ystretch ?? 0,
    hasstroke: env.hasstroke ?? 0,
    hasfill: env.hasfill ?? 0,
    logwidth: env.logwidth ?? log10OrZero(width),
    logheight: env.logheight ?? log10OrZero(height),
    pi: env.pi ?? Math.PI,
  };
}

interface FormulaLookup {
  modifier(index: number): number;
  equation(name: string): number;
  builtin(name: string): number | undefined;
}

/**
 * ODF 1.3 §19.171. `if(cond, a, b)` selects `a` when `cond > 0` and `b` when `cond <= 0`.
 * Division by zero and other non-finite results are `0`. Unknown names are `0`.
 */
export function evalOdfEquation(formula: string, env: OdfEquationEnv = {}): number {
  if (formula.length > MAX_FORMULA_CHARS) return 0;
  const builtins = builtinValues(env);
  const modifiers = env.modifiers ?? [];
  const equations = env.equations ?? {};
  const lookup: FormulaLookup = {
    modifier(index) {
      const v = modifiers[index];
      return v === undefined || !Number.isFinite(v) ? 0 : v;
    },
    equation(name) {
      const v = equations[name];
      return v === undefined || !Number.isFinite(v) ? 0 : v;
    },
    builtin(name) {
      return Object.prototype.hasOwnProperty.call(builtins, name) ? builtins[name] : undefined;
    },
  };
  return finiteOrZero(parseFormula(formula, lookup));
}

/**
 * Evaluates `draw:equation` children in document order. Later formulas read earlier
 * `?name` results. A cycle or a chain deeper than 32 returns `0` for the looping name.
 */
export function evalOdfEquations(
  equations: readonly OdfEquationDef[],
  modifiers: readonly number[],
  viewBox: OdfViewBox,
  overrides: Partial<OdfEquationEnv> = {},
): Readonly<Record<string, number>> {
  const limited = equations.slice(0, MAX_EQUATIONS).filter((eq) => eq.name !== '');
  const formulas = new Map<string, string>();
  for (const eq of limited) formulas.set(eq.name, eq.formula);
  const values = new Map<string, number>();
  const stack: string[] = [];
  const baseEnv: OdfEquationEnv = {
    modifiers,
    left: viewBox.minX,
    top: viewBox.minY,
    width: viewBox.width,
    height: viewBox.height,
    right: viewBox.minX + viewBox.width,
    bottom: viewBox.minY + viewBox.height,
    logwidth: log10OrZero(viewBox.width),
    logheight: log10OrZero(viewBox.height),
    ...overrides,
  };
  const builtins = builtinValues(baseEnv);

  const lookup: FormulaLookup = {
    modifier(index) {
      const v = modifiers[index];
      return v === undefined || !Number.isFinite(v) ? 0 : v;
    },
    equation(name) {
      const cached = values.get(name);
      if (cached !== undefined) return cached;
      if (stack.includes(name) || stack.length >= MAX_EQUATION_DEPTH) return 0;
      const formula = formulas.get(name);
      if (formula === undefined) return 0;
      stack.push(name);
      const value = finiteOrZero(parseFormula(formula, lookup));
      stack.pop();
      values.set(name, value);
      return value;
    },
    builtin(name) {
      return Object.prototype.hasOwnProperty.call(builtins, name) ? builtins[name] : undefined;
    },
  };

  const out: Record<string, number> = {};
  for (const eq of limited) {
    out[eq.name] = lookup.equation(eq.name);
  }
  return out;
}

function parseFormula(formula: string, lookup: FormulaLookup): number {
  const s = formula;
  const len = s.length;
  let i = 0;
  let depth = 0;

  const skip = (): void => {
    while (i < len && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i += 1;
  };

  const skipExpr = (): void => {
    let nest = 0;
    while (i < len) {
      const c = s[i];
      if (c === '(') {
        nest += 1;
        i += 1;
        continue;
      }
      if (c === ')') {
        if (nest === 0) return;
        nest -= 1;
        i += 1;
        continue;
      }
      if (c === ',' && nest === 0) return;
      i += 1;
    }
  };

  const parseExpr = (): number => {
    if (depth > MAX_PARSE_DEPTH) {
      skipExpr();
      return 0;
    }
    depth += 1;
    try {
      let left = parseTerm();
      for (;;) {
        skip();
        const op = s[i];
        if (op !== '+' && op !== '-') break;
        i += 1;
        const right = parseTerm();
        left = finiteOrZero(op === '+' ? left + right : left - right);
      }
      return left;
    } finally {
      depth -= 1;
    }
  };

  const parseTerm = (): number => {
    let left = parseUnary();
    for (;;) {
      skip();
      const op = s[i];
      if (op !== '*' && op !== '/') break;
      i += 1;
      const right = parseUnary();
      if (op === '/') left = right === 0 ? 0 : finiteOrZero(left / right);
      else left = finiteOrZero(left * right);
    }
    return left;
  };

  const parseUnary = (): number => {
    skip();
    if (s[i] === '+') {
      i += 1;
      return parseUnary();
    }
    if (s[i] === '-') {
      i += 1;
      return finiteOrZero(-parseUnary());
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    skip();
    const c = s[i];
    if (c === undefined) return 0;
    if (c === '(') {
      i += 1;
      const v = parseExpr();
      skip();
      if (s[i] === ')') i += 1;
      return v;
    }
    if (c === '$') {
      i += 1;
      const start = i;
      while (i < len && s[i]! >= '0' && s[i]! <= '9') i += 1;
      const index = Number.parseInt(s.slice(start, i), 10);
      return Number.isFinite(index) ? lookup.modifier(index) : 0;
    }
    if (c === '?') {
      i += 1;
      const name = readIdent();
      return name === '' ? 0 : lookup.equation(name);
    }
    if ((c >= '0' && c <= '9') || c === '.') {
      return readNumber();
    }
    const ident = readIdent();
    if (ident === '') return 0;
    skip();
    if (s[i] === '(') {
      i += 1;
      return callFunction(ident);
    }
    const builtin = lookup.builtin(ident);
    return builtin === undefined ? 0 : builtin;
  };

  const readIdent = (): string => {
    const start = i;
    const c0 = s[i];
    if (c0 === undefined || !isIdentStart(c0)) return '';
    i += 1;
    while (i < len && isIdentPart(s[i]!)) i += 1;
    return s.slice(start, i);
  };

  const readNumber = (): number => {
    const start = i;
    while (i < len && s[i]! >= '0' && s[i]! <= '9') i += 1;
    if (s[i] === '.') {
      i += 1;
      while (i < len && s[i]! >= '0' && s[i]! <= '9') i += 1;
    }
    if (s[i] === 'e' || s[i] === 'E') {
      const e = i;
      i += 1;
      if (s[i] === '+' || s[i] === '-') i += 1;
      const exp = i;
      while (i < len && s[i]! >= '0' && s[i]! <= '9') i += 1;
      if (i === exp) i = e;
    }
    const n = Number(s.slice(start, i));
    return Number.isFinite(n) ? n : 0;
  };

  const callFunction = (name: string): number => {
    if (name === 'if') {
      const cond = parseExpr();
      skip();
      if (s[i] === ',') i += 1;
      if (cond > 0) {
        const taken = parseExpr();
        skip();
        if (s[i] === ',') {
          i += 1;
          skipExpr();
        }
        skip();
        if (s[i] === ')') i += 1;
        return taken;
      }
      skipExpr();
      skip();
      if (s[i] === ',') i += 1;
      const taken = parseExpr();
      skip();
      if (s[i] === ')') i += 1;
      return taken;
    }
    const args: number[] = [];
    skip();
    if (s[i] !== ')') {
      args.push(parseExpr());
      for (;;) {
        skip();
        if (s[i] !== ',') break;
        i += 1;
        args.push(parseExpr());
        if (args.length >= 16) break;
      }
    }
    skip();
    if (s[i] === ')') i += 1;
    return applyFunction(name, args);
  };

  return finiteOrZero(parseExpr());
}

function isIdentStart(c: string): boolean {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_';
}

function isIdentPart(c: string): boolean {
  return isIdentStart(c) || (c >= '0' && c <= '9');
}

function applyFunction(name: string, args: readonly number[]): number {
  const a = args[0] ?? 0;
  const b = args[1] ?? 0;
  switch (name) {
    case 'abs':
      return Math.abs(a);
    case 'sqrt':
      return a > 0 ? Math.sqrt(a) : 0;
    case 'sin':
      return Math.sin(a);
    case 'cos':
      return Math.cos(a);
    case 'tan': {
      const v = Math.tan(a);
      return Number.isFinite(v) ? v : 0;
    }
    case 'atan':
      return Math.atan(a);
    case 'atan2':
      return Math.atan2(a, b);
    case 'min':
      return args.length === 0 ? 0 : Math.min(...args);
    case 'max':
      return args.length === 0 ? 0 : Math.max(...args);
    case 'log':
      return a > 0 ? Math.log(a) : 0;
    default:
      return 0;
  }
}

/** Resolves a path parameter (`12`, `$0`, `?f0`) to a finite number. */
export function resolveOdfPathToken(
  token: string,
  modifiers: readonly number[],
  equations: Readonly<Record<string, number>>,
): number | undefined {
  if (token.startsWith('?')) {
    const v = equations[token.slice(1)];
    return v === undefined || !Number.isFinite(v) ? 0 : v;
  }
  if (token.startsWith('$')) {
    const index = Number.parseInt(token.slice(1), 10);
    if (!Number.isFinite(index) || index < 0) return 0;
    const v = modifiers[index];
    return v === undefined || !Number.isFinite(v) ? 0 : v;
  }
  const n = Number(token);
  return Number.isFinite(n) ? n : undefined;
}

function formatPathNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n);
  if (Math.abs(n - rounded) < 1e-6) return String(Object.is(rounded, -0) ? 0 : rounded);
  const text = n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return text === '-0' ? '0' : text;
}

function tokenImage(token: string, value: number): string {
  if (!token.startsWith('$') && !token.startsWith('?') && /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
    return token;
  }
  return formatPathNumber(value);
}

function isPathCommand(token: string): boolean {
  return token.length === 1 && PATH_COMMANDS.has(token);
}

/**
 * Expands an ODF `draw:enhanced-path` into an SVG path `d` string.
 * `N` ends a subpath, `F`/`S` are subpath flags (consumed, not emitted).
 * `A`/`B` are counter-clockwise arcs, `W`/`V` clockwise; `X`/`Y` are quadrant beziers;
 * `T`/`U` are degree-angle ellipses. `?name` and `$N` are resolved before emission.
 */
export function expandOdfEnhancedPath(raw: string, env: OdfPathEnv = {}): string {
  const tokens = raw.trim().split(/\s+/).filter((token) => token !== '');
  if (tokens.length === 0 || tokens.length > MAX_PATH_TOKENS) return '';
  const modifiers = env.modifiers ?? [];
  const equations = env.equations ?? {};
  const out: string[] = [];
  let i = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let have = false;
  let stop = false;

  const hasValue = (): boolean => {
    const token = tokens[i];
    return token !== undefined && !isPathCommand(token) && resolveOdfPathToken(token, modifiers, equations) !== undefined;
  };

  const readNum = (): number | undefined => {
    const token = tokens[i];
    if (token === undefined || isPathCommand(token)) return undefined;
    const n = resolveOdfPathToken(token, modifiers, equations);
    if (n === undefined) return undefined;
    i += 1;
    return n;
  };

  const readImage = (): { n: number; text: string } | undefined => {
    const token = tokens[i];
    if (token === undefined || isPathCommand(token)) return undefined;
    const n = resolveOdfPathToken(token, modifiers, equations);
    if (n === undefined) return undefined;
    i += 1;
    return { n, text: tokenImage(token, n) };
  };

  while (i < tokens.length && !stop) {
    const cmd = tokens[i]!;
    if (!isPathCommand(cmd)) {
      out.push(cmd);
      i += 1;
      continue;
    }
    if (cmd === 'N' || cmd === 'F' || cmd === 'S') {
      i += 1;
      continue;
    }
    if (cmd === 'U' || cmd === 'T') {
      i += 1;
      const x = readNum();
      const y = readNum();
      const rx = readNum();
      const ry = readNum();
      const t0 = readNum();
      const t1 = readNum();
      if (x === undefined || y === undefined || rx === undefined || ry === undefined || t0 === undefined || t1 === undefined) {
        stop = true;
        break;
      }
      out.push(emitAngleEllipse(x, y, rx, ry, t0, t1, cmd));
      const end = angleEllipseEnd(x, y, rx, ry, t0, t1);
      sx = end.sx;
      sy = end.sy;
      cx = end.cx;
      cy = end.cy;
      have = true;
      continue;
    }
    if (cmd === 'X' || cmd === 'Y') {
      i += 1;
      if (!hasValue()) {
        stop = true;
        break;
      }
      while (hasValue()) {
        const x = readNum();
        const y = readNum();
        if (x === undefined || y === undefined) {
          stop = true;
          break;
        }
        if (!have) {
          out.push(`M ${formatPathNumber(x)} ${formatPathNumber(y)}`);
          sx = x;
          sy = y;
        } else {
          out.push(emitQuadrant(cx, cy, x, y, cmd));
        }
        cx = x;
        cy = y;
        have = true;
      }
      continue;
    }
    if (cmd === 'A' || cmd === 'B' || cmd === 'W' || cmd === 'V') {
      i += 1;
      if (!hasValue()) {
        stop = true;
        break;
      }
      const clockwise = cmd === 'W' || cmd === 'V';
      const arcOnly = cmd === 'B' || cmd === 'V';
      while (hasValue() && !stop) {
        const vals: number[] = [];
        for (let k = 0; k < 8; k += 1) {
          const n = readNum();
          if (n === undefined) break;
          vals.push(n);
        }
        if (vals.length < 8) {
          stop = true;
          break;
        }
        const arc = emitEllipseArc(
          vals[0]!, vals[1]!, vals[2]!, vals[3]!, vals[4]!, vals[5]!, vals[6]!, vals[7]!,
          clockwise,
        );
        if (arc === undefined) continue;
        if (arcOnly || !have) {
          out.push(`M ${formatPathNumber(arc.start.x)} ${formatPathNumber(arc.start.y)}`);
          sx = arc.start.x;
          sy = arc.start.y;
        } else if (Math.hypot(cx - arc.start.x, cy - arc.start.y) > 1e-4) {
          out.push(`L ${formatPathNumber(arc.start.x)} ${formatPathNumber(arc.start.y)}`);
        }
        if (arc.cubics !== '') out.push(arc.cubics);
        cx = arc.end.x;
        cy = arc.end.y;
        have = true;
      }
      continue;
    }
    if (cmd === 'Z') {
      out.push('Z');
      i += 1;
      if (have) {
        cx = sx;
        cy = sy;
      }
      continue;
    }
    out.push(cmd);
    i += 1;
    const nums: number[] = [];
    while (i < tokens.length && !isPathCommand(tokens[i]!)) {
      const read = readImage();
      if (read === undefined) break;
      out.push(read.text);
      nums.push(read.n);
    }
    applyDrawCommand(cmd, nums);
  }

  function applyDrawCommand(cmd: string, nums: number[]): void {
    if (cmd === 'M' || cmd === 'L') {
      for (let k = 0; k + 1 < nums.length; k += 2) {
        const x = nums[k]!;
        const y = nums[k + 1]!;
        if (cmd === 'M' && k === 0) {
          sx = x;
          sy = y;
        }
        cx = x;
        cy = y;
        have = true;
      }
      return;
    }
    if (cmd === 'C') {
      for (let k = 0; k + 5 < nums.length; k += 6) {
        cx = nums[k + 4]!;
        cy = nums[k + 5]!;
        have = true;
      }
      return;
    }
    if (cmd === 'Q') {
      for (let k = 0; k + 3 < nums.length; k += 4) {
        cx = nums[k + 2]!;
        cy = nums[k + 3]!;
        have = true;
      }
    }
  }

  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function emitAngleEllipse(
  x: number,
  y: number,
  rx: number,
  ry: number,
  t0: number,
  t1: number,
  cmd: 'U' | 'T',
): string {
  const span = Math.abs(t1 - t0);
  if (span >= 359.9 || span < 1e-6) {
    const top = `${x} ${y - ry}`;
    const bot = `${x} ${y + ry}`;
    return `M ${top} A ${rx} ${ry} 0 1 0 ${bot} A ${rx} ${ry} 0 1 0 ${top} Z`;
  }
  const rad0 = (t0 * Math.PI) / 180;
  const rad1 = (t1 * Math.PI) / 180;
  const x0 = x + rx * Math.cos(rad0);
  const y0 = y - ry * Math.sin(rad0);
  const x1 = x + rx * Math.cos(rad1);
  const y1 = y - ry * Math.sin(rad1);
  const large = span > 180 ? 1 : 0;
  const sweep = cmd === 'U' ? 1 : 0;
  return `M ${x0} ${y0} A ${rx} ${ry} 0 ${large} ${sweep} ${x1} ${y1}`;
}

function angleEllipseEnd(
  x: number,
  y: number,
  rx: number,
  ry: number,
  t0: number,
  t1: number,
): { sx: number; sy: number; cx: number; cy: number } {
  const span = Math.abs(t1 - t0);
  if (span >= 359.9 || span < 1e-6) {
    const topY = y - ry;
    return { sx: x, sy: topY, cx: x, cy: topY };
  }
  const rad0 = (t0 * Math.PI) / 180;
  const rad1 = (t1 * Math.PI) / 180;
  return {
    sx: x + rx * Math.cos(rad0),
    sy: y - ry * Math.sin(rad0),
    cx: x + rx * Math.cos(rad1),
    cy: y - ry * Math.sin(rad1),
  };
}

function emitQuadrant(x0: number, y0: number, x1: number, y1: number, cmd: 'X' | 'Y'): string {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const c1x = cmd === 'X' ? x0 + QUADRANT_KAPPA * dx : x0;
  const c1y = cmd === 'X' ? y0 : y0 + QUADRANT_KAPPA * dy;
  const c2x = cmd === 'X' ? x1 : x1 - QUADRANT_KAPPA * dx;
  const c2y = cmd === 'X' ? y1 - QUADRANT_KAPPA * dy : y1;
  return `C ${formatPathNumber(c1x)} ${formatPathNumber(c1y)} ${formatPathNumber(c2x)} ${formatPathNumber(c2y)} ${formatPathNumber(x1)} ${formatPathNumber(y1)}`;
}

interface ArcPoint {
  readonly x: number;
  readonly y: number;
}

function pointOnEllipse(cx: number, cy: number, rx: number, ry: number, theta: number): ArcPoint {
  return { x: cx + rx * Math.cos(theta), y: cy - ry * Math.sin(theta) };
}

function parametricAngle(cx: number, cy: number, rx: number, ry: number, px: number, py: number): number {
  const ang = Math.atan2(-(py - cy), px - cx);
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const denom = Math.hypot(c / rx, s / ry);
  if (denom === 0) return 0;
  const scale = 1 / denom;
  const x = cx + scale * c;
  const y = cy - scale * s;
  return Math.atan2(-(y - cy) / ry, (x - cx) / rx);
}

function emitCubicSpan(cx: number, cy: number, rx: number, ry: number, t0: number, t1: number): string {
  const p0 = pointOnEllipse(cx, cy, rx, ry, t0);
  const p1 = pointOnEllipse(cx, cy, rx, ry, t1);
  const dt = t1 - t0;
  const k = (4 / 3) * Math.tan(dt / 4);
  const c1x = p0.x + k * (-rx * Math.sin(t0));
  const c1y = p0.y + k * (-ry * Math.cos(t0));
  const c2x = p1.x - k * (-rx * Math.sin(t1));
  const c2y = p1.y - k * (-ry * Math.cos(t1));
  return `C ${formatPathNumber(c1x)} ${formatPathNumber(c1y)} ${formatPathNumber(c2x)} ${formatPathNumber(c2y)} ${formatPathNumber(p1.x)} ${formatPathNumber(p1.y)}`;
}

function emitEllipseArc(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x4: number,
  y4: number,
  clockwise: boolean,
): { start: ArcPoint; end: ArcPoint; cubics: string } | undefined {
  const rx = Math.abs(x2 - x1) / 2;
  const ry = Math.abs(y2 - y1) / 2;
  if (rx < 1e-9 || ry < 1e-9) return undefined;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const a0 = parametricAngle(cx, cy, rx, ry, x3, y3);
  let a1 = parametricAngle(cx, cy, rx, ry, x4, y4);
  if (clockwise) {
    while (a1 > a0) a1 -= Math.PI * 2;
    if (a0 - a1 < 1e-6) a1 = a0 - Math.PI * 2;
  } else {
    while (a1 < a0) a1 += Math.PI * 2;
    if (a1 - a0 < 1e-6) a1 = a0 + Math.PI * 2;
  }
  const parts: string[] = [];
  const dir = clockwise ? -1 : 1;
  const maxStep = Math.PI / 2;
  let t = a0;
  let guard = 0;
  while ((dir > 0 ? t < a1 - 1e-8 : t > a1 + 1e-8) && guard < 8) {
    let next = t + dir * maxStep;
    if (dir > 0 && next > a1) next = a1;
    if (dir < 0 && next < a1) next = a1;
    parts.push(emitCubicSpan(cx, cy, rx, ry, t, next));
    t = next;
    guard += 1;
  }
  return {
    start: pointOnEllipse(cx, cy, rx, ry, a0),
    end: pointOnEllipse(cx, cy, rx, ry, a1),
    cubics: parts.join(' '),
  };
}

export interface OdfTextInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/**
 * First `draw:text-areas` quad (`left top right bottom`, viewBox units) as padding
 * inside a shape of `widthPt` × `heightPt`. A full-bleed quad returns `undefined`.
 */
export function odfTextAreaInsetsPt(
  raw: string | undefined,
  viewBox: OdfViewBox,
  widthPt: number,
  heightPt: number,
  modifiers: readonly number[] = [],
  equations: Readonly<Record<string, number>> = {},
): OdfTextInsets | undefined {
  if (raw === undefined || raw.trim() === '' || viewBox.width <= 0 || viewBox.height <= 0) return undefined;
  if (!(widthPt > 0) || !(heightPt > 0)) return undefined;
  const tokens = raw.trim().split(/\s+/);
  const nums: number[] = [];
  for (const token of tokens) {
    const n = resolveOdfPathToken(token, modifiers, equations);
    if (n === undefined) return undefined;
    nums.push(n);
    if (nums.length === 4) break;
  }
  if (nums.length < 4) return undefined;
  const l = nums[0]!;
  const t = nums[1]!;
  const r = nums[2]!;
  const b = nums[3]!;
  const clamp = (n: number, limit: number): number => Math.min(limit, Math.max(0, n));
  let left = clamp(((l - viewBox.minX) / viewBox.width) * widthPt, widthPt);
  let right = clamp(((viewBox.minX + viewBox.width - r) / viewBox.width) * widthPt, widthPt);
  let top = clamp(((t - viewBox.minY) / viewBox.height) * heightPt, heightPt);
  let bottom = clamp(((viewBox.minY + viewBox.height - b) / viewBox.height) * heightPt, heightPt);
  if (left + right > widthPt) {
    const scale = widthPt / (left + right);
    left *= scale;
    right *= scale;
  }
  if (top + bottom > heightPt) {
    const scale = heightPt / (top + bottom);
    top *= scale;
    bottom *= scale;
  }
  const round = (n: number): number => Number(n.toFixed(3));
  left = round(left);
  right = round(right);
  top = round(top);
  bottom = round(bottom);
  if (left === 0 && right === 0 && top === 0 && bottom === 0) return undefined;
  return { top, right, bottom, left };
}
