/**
 * PDF shading and function evaluation (ISO 32000-1 §7.10, §8.7.4.5.4).
 */
import { isStream, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import { resolveColorSpace, rgbToHex, type ColorSpace } from './colors.js';
import type { PdfGradientStop, PdfLinearGradient, PdfRadialGradient } from '../../ir/types.js';
import { multiplyMatrix, type Matrix } from './specHelpers.js';
import { encodePng } from './images.js';
import type { PdfReader } from './xref.js';

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function nums(reader: PdfReader, o: PdfObj | undefined): number[] {
  return reader.numbers(o);
}

function encodeValue(t: number, domain: readonly [number, number], encode: readonly [number, number]): number {
  const [d0, d1] = domain;
  const span = d1 - d0;
  const u = span === 0 ? 0 : (t - d0) / span;
  const [e0, e1] = encode;
  return e0 + clamp01(u) * (e1 - e0);
}

function decodeValue(v: number, decode: readonly number[], range: readonly number[], compIndex: number): number {
  const i = compIndex * 2;
  const d0 = decode[i] ?? 0;
  const d1 = decode[i + 1] ?? 1;
  const r0 = range[i] ?? 0;
  const r1 = range[i + 1] ?? 1;
  const t = d1 === d0 ? 0 : (v - d0) / (d1 - d0);
  let out = r0 + t * (r1 - r0);
  if (r1 > r0) out = Math.min(r1, Math.max(r0, out));
  else out = Math.min(r0, Math.max(r1, out));
  return out;
}

function readSample(
  data: Uint8Array,
  index: number,
  bitsPerSample: number,
  numOutputs: number,
): number[] {
  const out: number[] = [];
  if (bitsPerSample === 8) {
    const base = index * numOutputs;
    for (let c = 0; c < numOutputs; c += 1) {
      out.push((data[base + c] ?? 0) / 255);
    }
    return out;
  }
  if (bitsPerSample === 16) {
    const base = index * numOutputs * 2;
    for (let c = 0; c < numOutputs; c += 1) {
      const hi = data[base + c * 2] ?? 0;
      const lo = data[base + c * 2 + 1] ?? 0;
      out.push(((hi << 8) | lo) / 65535);
    }
    return out;
  }
  const mask = (1 << bitsPerSample) - 1;
  for (let c = 0; c < numOutputs; c += 1) {
    const bitPos = (index * numOutputs + c) * bitsPerSample;
    const bytePos = Math.floor(bitPos / 8);
    const shift = 8 - bitsPerSample - (bitPos % 8);
    let v = 0;
    if (bytePos < data.length) {
      if (shift >= 0) v = (data[bytePos]! >> shift) & mask;
      else v = ((data[bytePos]! << -shift) | ((data[bytePos + 1] ?? 0) >> (8 + shift))) & mask;
    }
    out.push(mask === 0 ? 0 : v / mask);
  }
  return out;
}

function evaluateFunction0(
  reader: PdfReader,
  fn: PdfDict,
  stream: PdfStream,
  inputs: readonly number[],
): number[] | undefined {
  const domain = nums(reader, fn.m.get('Domain'));
  const range = nums(reader, fn.m.get('Range'));
  const sizeArr = nums(reader, fn.m.get('Size'));
  const bps = reader.num(fn.m.get('BitsPerSample')) ?? 8;
  const encode = nums(reader, fn.m.get('Encode'));
  const decode = nums(reader, fn.m.get('Decode'));
  const nIn = Math.max(1, domain.length / 2);
  const nOut = Math.max(1, range.length / 2);
  if (inputs.length < nIn || sizeArr.length < nIn) return undefined;
  const data = reader.decoded(stream);
  const sampleIndex = (coords: readonly number[]): number | undefined => {
    if (nIn === 1) {
      const d0 = domain[0] ?? 0;
      const d1 = domain[1] ?? 1;
      const sampleCount = Math.max(2, Math.trunc(sizeArr[0] ?? 2));
      const enc: [number, number] = [encode[0] ?? 0, encode[1] ?? sampleCount - 1];
      const et = encodeValue(coords[0] ?? 0, [d0, d1], enc);
      return Math.min(sampleCount - 1, Math.max(0, Math.round(et)));
    }
    const sizes = sizeArr.map((s) => Math.max(2, Math.trunc(s)));
    const idxs = new Array<number>(nIn);
    for (let k = 0; k < nIn; k += 1) {
      const d0 = domain[k * 2] ?? 0;
      const d1 = domain[k * 2 + 1] ?? 1;
      const enc: [number, number] = [encode[k * 2] ?? 0, encode[k * 2 + 1] ?? (sizes[k]! - 1)];
      const et = encodeValue(coords[k] ?? 0, [d0, d1], enc);
      idxs[k] = Math.min(sizes[k]! - 1, Math.max(0, Math.round(et)));
    }
    let stride = 1;
    let index = 0;
    for (let k = nIn - 1; k >= 0; k -= 1) {
      index += idxs[k]! * stride;
      stride *= sizes[k]!;
    }
    return index;
  };
  const sampleAt = (coords: readonly number[]): number[] => {
    if (nIn === 1) {
      const d0 = domain[0] ?? 0;
      const d1 = domain[1] ?? 1;
      const sampleCount = Math.max(2, Math.trunc(sizeArr[0] ?? 2));
      const enc: [number, number] = [encode[0] ?? 0, encode[1] ?? sampleCount - 1];
      const et = encodeValue(coords[0] ?? 0, [d0, d1], enc);
      const pos = et * (sampleCount - 1);
      const i0 = Math.min(sampleCount - 1, Math.max(0, Math.floor(pos)));
      const i1 = Math.min(sampleCount - 1, i0 + 1);
      const frac = pos - i0;
      const s0 = readSample(data, i0, bps, nOut);
      const s1 = readSample(data, i1, bps, nOut);
      const comps: number[] = [];
      for (let c = 0; c < nOut; c += 1) {
        const raw = s0[c]! * (1 - frac) + s1[c]! * frac;
        comps.push(decodeValue(raw, decode.length >= nOut * 2 ? decode : Array(nOut * 2).fill(0).flatMap(() => [0, 1]), range, c));
      }
      return comps;
    }
    const i = sampleIndex(coords);
    if (i === undefined) return [];
    const raw = readSample(data, i, bps, nOut);
    return raw.map((v, c) => decodeValue(v, decode.length >= nOut * 2 ? decode : Array(nOut * 2).fill(0).flatMap(() => [0, 1]), range, c));
  };
  return sampleAt(inputs);
}

function evaluateFunction2(reader: PdfReader, fn: PdfDict, t: number): number[] {
  const domain = nums(reader, fn.m.get('Domain'));
  const c0 = nums(reader, fn.m.get('C0'));
  const c1 = nums(reader, fn.m.get('C1'));
  const n = reader.num(fn.m.get('N')) ?? 1;
  const d0 = domain[0] ?? 0;
  const d1 = domain[1] ?? 1;
  const u = d1 === d0 ? 0 : clamp01((t - d0) / (d1 - d0));
  const tn = n === 1 ? u : u ** n;
  const outLen = Math.max(c0.length, c1.length, 1);
  const comps: number[] = [];
  for (let i = 0; i < outLen; i += 1) {
    const a = c0[i] ?? 0;
    const b = c1[i] ?? 0;
    comps.push(a + tn * (b - a));
  }
  return comps;
}

type PsToken = { readonly kind: 'num'; readonly v: number } | { readonly kind: 'op'; readonly v: string } | { readonly kind: 'proc'; readonly v: readonly PsToken[] };

function tokenizePsCalculator(src: string): readonly PsToken[] | undefined {
  const tokens: PsToken[] = [];
  let i = 0;
  const ws = () => {
    while (i < src.length && /\s/.test(src[i] as string)) i += 1;
  };
  const readProc = (): readonly PsToken[] | undefined => {
    if (src[i] !== '{') return undefined;
    i += 1;
    const inner: PsToken[] = [];
    for (;;) {
      ws();
      if (i >= src.length) return undefined;
      if (src[i] === '}') {
        i += 1;
        return inner;
      }
      if (src[i] === '{') {
        const proc = readProc();
        if (proc === undefined) return undefined;
        inner.push({ kind: 'proc', v: proc });
        continue;
      }
      const start = i;
      while (i < src.length && !/\s/.test(src[i] as string) && src[i] !== '{' && src[i] !== '}') i += 1;
      const tok = src.slice(start, i);
      const num = Number(tok);
      if (tok !== '' && Number.isFinite(num)) inner.push({ kind: 'num', v: num });
      else inner.push({ kind: 'op', v: tok });
    }
  };
  while (i < src.length) {
    ws();
    if (i >= src.length) break;
    if (src[i] === '{') {
      const proc = readProc();
      if (proc === undefined) return undefined;
      tokens.push({ kind: 'proc', v: proc });
      continue;
    }
    const start = i;
    while (i < src.length && !/\s/.test(src[i] as string) && src[i] !== '{' && src[i] !== '}') i += 1;
    const tok = src.slice(start, i);
    const num = Number(tok);
    if (tok !== '' && Number.isFinite(num)) tokens.push({ kind: 'num', v: num });
    else tokens.push({ kind: 'op', v: tok });
  }
  return tokens;
}

function runPsCalculator(tokens: readonly PsToken[], stack: number[]): boolean {
  const popN = (): number | undefined => (stack.length > 0 ? stack.pop() : undefined);
  const peekN = (n: number): number | undefined => (stack.length >= n ? stack[stack.length - n] : undefined);
  const popProc = (): readonly PsToken[] | undefined => {
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      const item = stack[k] as unknown;
      if (typeof item === 'object' && item !== null && (item as { __ps?: true }).__ps === true) {
        stack.splice(k, 1);
        return (item as { body: readonly PsToken[] }).body;
      }
    }
    return undefined;
  };
  const execTokens = (seq: readonly PsToken[]): boolean => {
    for (const t of seq) {
      if (t.kind === 'num') {
        stack.push(t.v);
        continue;
      }
      if (t.kind === 'proc') {
        stack.push({ __ps: true, body: t.v } as unknown as number);
        continue;
      }
      const op = t.v;
      if (op === 'if') {
        const procB = popProc();
        const cond = popN();
        if (cond === undefined || procB === undefined) return false;
        if (Math.trunc(cond) !== 0 && !execTokens(procB)) return false;
        continue;
      }
      if (op === 'ifelse') {
        const procF = popProc();
        const procT = popProc();
        const cond = popN();
        if (cond === undefined || procT === undefined || procF === undefined) return false;
        if (!execTokens(Math.trunc(cond) !== 0 ? procT : procF)) return false;
        continue;
      }
      switch (op) {
        case 'add': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a + b); break; }
        case 'sub': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a - b); break; }
        case 'mul': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a * b); break; }
        case 'div': { const b = popN(); const a = popN(); if (a === undefined || b === undefined || b === 0) return false; stack.push(a / b); break; }
        case 'idiv': { const b = popN(); const a = popN(); if (a === undefined || b === undefined || b === 0) return false; stack.push(Math.trunc(a / b)); break; }
        case 'mod': { const b = popN(); const a = popN(); if (a === undefined || b === undefined || b === 0) return false; stack.push(a % b); break; }
        case 'neg': { const a = popN(); if (a === undefined) return false; stack.push(-a); break; }
        case 'abs': { const a = popN(); if (a === undefined) return false; stack.push(Math.abs(a)); break; }
        case 'floor': { const a = popN(); if (a === undefined) return false; stack.push(Math.floor(a)); break; }
        case 'ceiling': { const a = popN(); if (a === undefined) return false; stack.push(Math.ceil(a)); break; }
        case 'round': { const a = popN(); if (a === undefined) return false; stack.push(Math.round(a)); break; }
        case 'truncate': { const a = popN(); if (a === undefined) return false; stack.push(Math.trunc(a)); break; }
        case 'sqrt': { const a = popN(); if (a === undefined || a < 0) return false; stack.push(Math.sqrt(a)); break; }
        case 'sin': { const a = popN(); if (a === undefined) return false; stack.push(Math.sin((a * Math.PI) / 180)); break; }
        case 'cos': { const a = popN(); if (a === undefined) return false; stack.push(Math.cos((a * Math.PI) / 180)); break; }
        case 'atan': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push((Math.atan2(a, b) * 180) / Math.PI); break; }
        case 'exp': { const a = popN(); if (a === undefined) return false; stack.push(Math.exp(a)); break; }
        case 'ln': { const a = popN(); if (a === undefined || a <= 0) return false; stack.push(Math.log(a)); break; }
        case 'log': { const a = popN(); if (a === undefined || a <= 0) return false; stack.push(Math.log10(a)); break; }
        case 'cvi': { const a = popN(); if (a === undefined) return false; stack.push(Math.trunc(a)); break; }
        case 'cvr': { const a = popN(); if (a === undefined) return false; stack.push(a); break; }
        case 'eq': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a === b ? 1 : 0); break; }
        case 'ne': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a !== b ? 1 : 0); break; }
        case 'gt': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a > b ? 1 : 0); break; }
        case 'ge': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a >= b ? 1 : 0); break; }
        case 'lt': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a < b ? 1 : 0); break; }
        case 'le': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push(a <= b ? 1 : 0); break; }
        case 'and': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push((Math.trunc(a) !== 0 && Math.trunc(b) !== 0) ? 1 : 0); break; }
        case 'or': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push((Math.trunc(a) !== 0 || Math.trunc(b) !== 0) ? 1 : 0); break; }
        case 'xor': { const b = popN(); const a = popN(); if (a === undefined || b === undefined) return false; stack.push((Math.trunc(a) !== 0) !== (Math.trunc(b) !== 0) ? 1 : 0); break; }
        case 'not': { const a = popN(); if (a === undefined) return false; stack.push(Math.trunc(a) === 0 ? 1 : 0); break; }
        case 'true': stack.push(1); break;
        case 'false': stack.push(0); break;
        case 'dup': { const a = peekN(1); if (a === undefined) return false; stack.push(a); break; }
        case 'exch': {
          const b = popN();
          const a = popN();
          if (a === undefined || b === undefined) return false;
          stack.push(b, a);
          break;
        }
        case 'copy': {
          const n = popN();
          if (n === undefined || n < 0 || !Number.isInteger(n)) return false;
          if (n === 0) break;
          if (stack.length < n) return false;
          stack.push(...stack.slice(stack.length - n));
          break;
        }
        case 'pop': {
          if (stack.length === 0) return false;
          stack.pop();
          break;
        }
        case 'index': {
          const n = popN();
          if (n === undefined || n < 0 || !Number.isInteger(n) || stack.length < n + 1) return false;
          stack.push(stack[stack.length - 1 - n] as number);
          break;
        }
        case 'roll': {
          const j = popN();
          const n = popN();
          if (n === undefined || j === undefined || n <= 0 || !Number.isInteger(n) || !Number.isInteger(j)) return false;
          if (stack.length < n) return false;
          const top = stack.splice(stack.length - n);
          const shift = ((j % n) + n) % n;
          stack.push(...top.slice(shift), ...top.slice(0, shift));
          break;
        }
        default:
          return false;
      }
    }
    return true;
  };
  return execTokens(tokens);
}

function evaluateFunction4(reader: PdfReader, stream: PdfStream, inputs: readonly number[]): number[] | undefined {
  const range = nums(reader, stream.dict.m.get('Range'));
  const nOut = Math.max(1, range.length / 2);
  const body = new TextDecoder('latin1').decode(reader.decoded(stream));
  const trimmed = body.trim();
  const inner = trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1) : trimmed;
  const tokens = tokenizePsCalculator(inner);
  if (tokens === undefined) return undefined;
  const stack: number[] = [...inputs];
  if (!runPsCalculator(tokens, stack)) return undefined;
  const numsOnly = stack.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (numsOnly.length === 0) return undefined;
  const out = numsOnly.slice(-Math.max(nOut, numsOnly.length));
  while (out.length < nOut) out.unshift(out[0] ?? 0);
  return out.slice(-nOut);
}

function evaluateFunctionAt(
  reader: PdfReader,
  fnObj: PdfObj | undefined,
  inputs: readonly number[],
  depth: number,
): number[] | undefined {
  if (depth > 12) return undefined;
  const resolved = reader.resolve(fnObj ?? null);
  const stream = isStream(resolved) ? resolved : reader.stream(fnObj);
  const fn = stream?.dict ?? reader.dict(fnObj);
  if (fn === undefined) return undefined;
  const ftype = reader.num(fn.m.get('FunctionType'));
  if (ftype === 0 && stream !== undefined) return evaluateFunction0(reader, fn, stream, inputs);
  if (ftype === 2) return evaluateFunction2(reader, fn, inputs[0] ?? 0);
  if (ftype === 3) {
    const domain = nums(reader, fn.m.get('Domain'));
    const d0 = domain[0] ?? 0;
    const d1 = domain[1] ?? 1;
    const t = inputs[0] ?? 0;
    const u = d1 === d0 ? 0 : clamp01((t - d0) / (d1 - d0));
    const bounds = nums(reader, fn.m.get('Bounds'));
    const encode = nums(reader, fn.m.get('Encode'));
    const funcs = reader.array(fn.m.get('Functions'));
    const edges = [0, ...bounds, 1];
    let k = 0;
    for (let i = 0; i < edges.length - 1; i += 1) {
      if (u >= edges[i]! && u <= edges[i + 1]!) {
        k = i;
        break;
      }
    }
    const lo = edges[k]!;
    const hi = edges[k + 1]!;
    const encLo = encode[k * 2] ?? 0;
    const encHi = encode[k * 2 + 1] ?? 1;
    const local = hi === lo ? 0 : (u - lo) / (hi - lo);
    const subT = encLo + local * (encHi - encLo);
    const subFn = funcs?.[k];
    return evaluateFunctionAt(reader, subFn, [subT], depth + 1);
  }
  if (ftype === 4 && stream !== undefined) return evaluateFunction4(reader, stream, inputs);
  return undefined;
}

function evaluateFunction(
  reader: PdfReader,
  fnObj: PdfObj | undefined,
  t: number,
  depth: number,
): number[] | undefined {
  return evaluateFunctionAt(reader, fnObj, [t], depth);
}

function invertShadingMatrix(m: Matrix): Matrix | undefined {
  const d = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return undefined;
  return [
    m[3] / d,
    -m[1] / d,
    -m[2] / d,
    m[0] / d,
    (m[2] * m[5] - m[3] * m[4]) / d,
    (m[1] * m[4] - m[0] * m[5]) / d,
  ];
}

export interface RasterizedFunctionShading {
  readonly width: number;
  readonly height: number;
  readonly pngBytes: Uint8Array;
}

/** Samples a Type 1 function-based shading into an RGB PNG (ISO 32000-1 §8.7.4.5.2). */
export function rasterizeFunctionShadingType1(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  paintMatrix: Matrix,
  bboxPt: readonly [number, number, number, number],
): RasterizedFunctionShading | undefined {
  const domain = nums(reader, shading.m.get('Domain'));
  const x0d = domain[0] ?? 0;
  const x1d = domain[1] ?? 1;
  const y0d = domain[2] ?? 0;
  const y1d = domain[3] ?? 1;
  const [bx0, by0, bx1, by1] = bboxPt;
  const wPt = Math.max(1e-3, bx1 - bx0);
  const hPt = Math.max(1e-3, by1 - by0);
  const scale = Math.min(2, Math.max(1, Math.ceil(Math.max(wPt, hPt) / 85)));
  let width = Math.max(2, Math.ceil(wPt * scale));
  let height = Math.max(2, Math.ceil(hPt * scale));
  const fit = Math.min(1, 340 / Math.max(width, height));
  width = Math.max(2, Math.ceil(width * fit));
  height = Math.max(2, Math.ceil(height * fit));
  const inv = invertShadingMatrix(paintMatrix);
  if (inv === undefined) return undefined;
  const fnObj = shading.m.get('Function');
  const bg = nums(reader, shading.m.get('Background'));
  const pixels = new Uint8Array(width * height * 3);
  for (let py = 0; py < height; py += 1) {
    const yu = by0 + ((py + 0.5) / height) * hPt;
    for (let px = 0; px < width; px += 1) {
      const xu = bx0 + ((px + 0.5) / width) * wPt;
      let xd = inv[0] * xu + inv[2] * yu + inv[4];
      let yd = inv[1] * xu + inv[3] * yu + inv[5];
      xd = Math.min(x1d, Math.max(x0d, xd));
      yd = Math.min(y1d, Math.max(y0d, yd));
      let comps = evaluateFunctionAt(reader, fnObj, [xd, yd], 0);
      if (comps === undefined && bg.length > 0) comps = bg;
      if (comps === undefined) continue;
      const [r, g, b] = colorSpace.toRgb(comps);
      const o = (py * width + px) * 3;
      pixels[o] = r;
      pixels[o + 1] = g;
      pixels[o + 2] = b;
    }
  }
  return { width, height, pngBytes: encodePng(width, height, 3, pixels) };
}

export interface AxialShadingPaint {
  readonly gradient: PdfLinearGradient;
}

export interface RadialShadingPaint {
  readonly gradient: PdfRadialGradient;
}

export interface RasterizedRadialShading {
  readonly width: number;
  readonly height: number;
  readonly pngBytes: Uint8Array;
}

/** True when circles do not nest (ISO 32000-1 §8.7.4.5.5 non-overlap / eccentric cone). */
export function radialShadingCirclesNonNested(
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
): boolean {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  return dist + Math.min(r0, r1) > Math.max(r0, r1) + 1e-6;
}

/**
 * Pattern Type 2 radial fills that SVG `radialGradient` cannot match (`/Extend`, asymmetric `/Domain`,
 * or eccentric non-nested circles when extension is enabled).
 */
export function radialShadingNeedsRaster(reader: PdfReader, shading: PdfDict): boolean {
  const coords = nums(reader, shading.m.get('Coords'));
  if (coords.length < 6) return false;
  const [x0, y0, r0, x1, y1, r1] = coords as [number, number, number, number, number, number];
  const [extend0, extend1] = readExtend(reader, shading);
  const domain = nums(reader, shading.m.get('Domain'));
  const d0 = domain[0] ?? 0;
  const d1 = domain[1] ?? 1;
  const asymmetricDomain = Math.abs(d0) > 1e-6 || Math.abs(d1 - 1) > 1e-6;
  if (extend0 || extend1) {
    return asymmetricDomain || radialShadingCirclesNonNested(x0, y0, r0, x1, y1, r1) || Math.abs(r0) < 1e-6;
  }
  return asymmetricDomain;
}

function radialParamAt(
  x: number,
  y: number,
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
  t0: number,
  t1: number,
  extend0: boolean,
  extend1: boolean,
): number | undefined {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dr = r1 - r0;
  if (Math.hypot(dx, dy) < 1e-8 && Math.abs(dr) > 1e-10) {
    const dist = Math.hypot(x - x0, y - y0);
    let t = (dist - r0) / dr;
    if (t < t0) return extend0 ? t0 : undefined;
    if (t > t1) return extend1 ? t1 : undefined;
    return t;
  }
  const vx = x - x0;
  const vy = y - y0;
  const a = dx * dx + dy * dy - dr * dr;
  const b = -2 * (vx * dx + vy * dy + r0 * dr);
  const c = vx * vx + vy * vy - r0 * r0;
  const roots: number[] = [];
  if (Math.abs(a) < 1e-14) {
    if (Math.abs(b) > 1e-14) roots.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      roots.push((-b - sq) / (2 * a));
      roots.push((-b + sq) / (2 * a));
    }
  }
  const candidates = roots.filter((r) => Number.isFinite(r));
  if (candidates.length === 0) return undefined;
  const inDomain = candidates.filter((r) => r >= t0 - 1e-6 && r <= t1 + 1e-6);
  if (inDomain.length > 0) {
    return inDomain.reduce((best, r) => (Math.abs(r - t0) < Math.abs(best - t0) ? r : best));
  }
  const below = candidates.filter((r) => r < t0);
  const above = candidates.filter((r) => r > t1);
  if (extend0 && below.length > 0) return t0;
  if (extend1 && above.length > 0) return t1;
  return undefined;
}

function readExtend(reader: PdfReader, shading: PdfDict): readonly [boolean, boolean] {
  const ext = reader.array(shading.m.get('Extend'));
  if (ext === undefined || ext.length < 2) return [false, false];
  return [reader.resolve(ext[0]) === true, reader.resolve(ext[1]) === true];
}

function readBackgroundHex(reader: PdfReader, shading: PdfDict, colorSpace: ColorSpace): string | undefined {
  const bg = nums(reader, shading.m.get('Background'));
  if (bg.length === 0) return undefined;
  return rgbToHex(colorSpace.toRgb(bg));
}

function dedupeStops(stops: PdfGradientStop[]): PdfGradientStop[] {
  const deduped: PdfGradientStop[] = [];
  for (const s of stops) {
    const last = deduped[deduped.length - 1];
    if (last !== undefined && last.color === s.color && last.offset === s.offset) continue;
    if (last !== undefined && last.color === s.color) continue;
    deduped.push(s);
  }
  return deduped;
}

/** Samples a 1-in function into gradient color stops (ISO 32000-1 §7.10). */
export function sampleShadingFunctionStops(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  useBackground: boolean,
): PdfGradientStop[] | undefined {
  const domain = nums(reader, shading.m.get('Domain'));
  const d0 = domain[0] ?? 0;
  const d1 = domain[1] ?? 1;
  const [extend0, extend1] = readExtend(reader, shading);
  const background = useBackground ? readBackgroundHex(reader, shading, colorSpace) : undefined;
  const fnObj = shading.m.get('Function');
  const sampleTs = [0, 0.0625, 0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.5625, 0.625, 0.6875, 0.75, 0.8125, 0.875, 0.9375, 1];
  const samples: PdfGradientStop[] = [];
  for (const frac of sampleTs) {
    const t = d0 + frac * (d1 - d0);
    const comps = evaluateFunction(reader, fnObj, t, 0);
    if (comps === undefined) continue;
    const rgb = colorSpace.toRgb(comps);
    samples.push({ offset: frac, color: rgbToHex(rgb) });
  }
  if (samples.length === 0) return undefined;
  const out = dedupeStops(samples);
  if (!extend0 && background !== undefined && out[0] !== undefined) {
    out.unshift({ offset: 0, color: background });
  }
  if (!extend1 && background !== undefined) {
    out.push({ offset: 1, color: background });
  }
  return out;
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Transforms a radius in shading space through an affine map (ISO 32000-1 §8.7.4.5.5). */
export function transformShadingRadius(m: Matrix, x: number, y: number, r: number): number {
  if (r === 0) return 0;
  const x0 = m[0] * x + m[2] * y + m[4];
  const y0 = m[1] * x + m[3] * y + m[5];
  const x1 = m[0] * (x + r) + m[2] * y + m[4];
  const y1 = m[1] * (x + r) + m[3] * y + m[5];
  return Math.hypot(x1 - x0, y1 - y0);
}

/** Samples a Type 2 axial shading into a linear-gradient IR structure. */
export function sampleAxialShadingType2(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  useBackground: boolean,
): AxialShadingPaint | undefined {
  const coords = nums(reader, shading.m.get('Coords'));
  if (coords.length < 4) return undefined;
  const stops = sampleShadingFunctionStops(reader, shading, colorSpace, useBackground);
  if (stops === undefined || stops.length === 0) return undefined;
  return {
    gradient: {
      x1: r3(x1),
      y1: r3(y1),
      x2: r3(x2),
      y2: r3(y2),
      stops,
    },
  };
}

/** Samples a Type 3 radial shading into an RGB PNG (ISO 32000-1 §8.7.4.5.5). */
export function rasterizeRadialShadingType3(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  paintMatrix: Matrix,
  bboxPt: readonly [number, number, number, number],
  useBackground: boolean,
): RasterizedRadialShading | undefined {
  const coords = nums(reader, shading.m.get('Coords'));
  if (coords.length < 6) return undefined;
  const [x0, y0, r0, x1, y1, r1] = coords as [number, number, number, number, number, number];
  const domain = nums(reader, shading.m.get('Domain'));
  const t0d = domain[0] ?? 0;
  const t1d = domain[1] ?? 1;
  const [extend0, extend1] = readExtend(reader, shading);
  const [bx0, by0, bx1, by1] = bboxPt;
  const wPt = Math.max(1e-3, bx1 - bx0);
  const hPt = Math.max(1e-3, by1 - by0);
  const scale = Math.min(3, Math.max(1, Math.ceil(Math.max(wPt, hPt) / 60)));
  let width = Math.max(2, Math.ceil(wPt * scale));
  let height = Math.max(2, Math.ceil(hPt * scale));
  const fit = Math.min(1, 512 / Math.max(width, height));
  width = Math.max(2, Math.ceil(width * fit));
  height = Math.max(2, Math.ceil(height * fit));
  const inv = invertShadingMatrix(paintMatrix);
  if (inv === undefined) return undefined;
  const fnObj = shading.m.get('Function');
  const bg = nums(reader, shading.m.get('Background'));
  const bgRgb = bg.length > 0 ? colorSpace.toRgb(bg) : undefined;
  const pixels = new Uint8Array(width * height * 3);
  for (let py = 0; py < height; py += 1) {
    const yu = by0 + ((py + 0.5) / height) * hPt;
    for (let px = 0; px < width; px += 1) {
      const xu = bx0 + ((px + 0.5) / width) * wPt;
      const xs = inv[0] * xu + inv[2] * yu + inv[4];
      const ys = inv[1] * xu + inv[3] * yu + inv[5];
      const t = radialParamAt(xs, ys, x0, y0, r0, x1, y1, r1, t0d, t1d, extend0, extend1);
      let comps: number[] | undefined;
      if (t !== undefined) comps = evaluateFunction(reader, fnObj, t, 0);
      else if (useBackground && bg.length > 0) comps = bg;
      if (comps === undefined) {
        if (bgRgb !== undefined) {
          const o = (py * width + px) * 3;
          pixels[o] = bgRgb[0]!;
          pixels[o + 1] = bgRgb[1]!;
          pixels[o + 2] = bgRgb[2]!;
        }
        continue;
      }
      const [r, g, b] = colorSpace.toRgb(comps);
      const o = (py * width + px) * 3;
      pixels[o] = r;
      pixels[o + 1] = g;
      pixels[o + 2] = b;
    }
  }
  return { width, height, pngBytes: encodePng(width, height, 3, pixels) };
}

/** Samples a Type 3 radial shading into a radial-gradient IR structure. */
export function sampleRadialShadingType3(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  mapPoint: (x: number, y: number) => readonly [number, number],
  mapRadius: (x: number, y: number, r: number) => number,
  useBackground: boolean,
): RadialShadingPaint | undefined {
  const coords = nums(reader, shading.m.get('Coords'));
  if (coords.length < 6) return undefined;
  const [x0, y0, r0, x1, y1, r1] = coords as [number, number, number, number, number, number];
  const [fx, fy] = mapPoint(x0, y0);
  const [cx, cy] = mapPoint(x1, y1);
  const fr = mapRadius(x0, y0, r0);
  const r = mapRadius(x1, y1, r1);
  const stops = sampleShadingFunctionStops(reader, shading, colorSpace, useBackground);
  if (stops === undefined || stops.length === 0) return undefined;
  return {
    gradient: {
      fx: r3(fx),
      fy: r3(fy),
      fr: r3(fr),
      cx: r3(cx),
      cy: r3(cy),
      r: r3(r),
      stops,
    },
  };
}

export function resolveShadingDict(reader: PdfReader, obj: PdfObj | undefined): PdfDict | undefined {
  const s = reader.stream(obj);
  if (s !== undefined) return s.dict;
  return reader.dict(obj);
}

export function shadingColorSpace(
  reader: PdfReader,
  shading: PdfDict,
  csResolver: (name: string) => PdfObj | undefined,
): ColorSpace {
  const cs = shading.m.get('ColorSpace');
  if (cs !== undefined) {
    return resolveColorSpace(reader, cs, csResolver);
  }
  return resolveColorSpace(reader, { t: 'name', v: 'DeviceRGB' }, csResolver);
}