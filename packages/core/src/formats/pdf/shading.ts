/**
 * PDF shading and function evaluation (ISO 32000-1 §7.10, §8.7.4.5.4).
 */
import { isStream, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import { resolveColorSpace, rgbToHex, type ColorSpace } from './colors.js';
import type { PdfGradientStop, PdfLinearGradient, PdfRadialGradient } from '../../ir/types.js';
import type { Matrix } from './specHelpers.js';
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
  t: number,
): number[] | undefined {
  const domain = nums(reader, fn.m.get('Domain'));
  const range = nums(reader, fn.m.get('Range'));
  const sizeArr = nums(reader, fn.m.get('Size'));
  const bps = reader.num(fn.m.get('BitsPerSample')) ?? 8;
  const encode = nums(reader, fn.m.get('Encode'));
  const decode = nums(reader, fn.m.get('Decode'));
  const d0 = domain[0] ?? 0;
  const d1 = domain[1] ?? 1;
  const nIn = domain.length / 2 || 1;
  const nOut = range.length / 2 || 1;
  if (nIn !== 1 || sizeArr[0] === undefined) return undefined;
  const sampleCount = Math.max(2, Math.trunc(sizeArr[0]));
  const enc: [number, number] = [encode[0] ?? 0, encode[1] ?? sampleCount - 1];
  const et = encodeValue(t, [d0, d1], enc);
  const pos = et * (sampleCount - 1);
  const i0 = Math.min(sampleCount - 1, Math.max(0, Math.floor(pos)));
  const i1 = Math.min(sampleCount - 1, i0 + 1);
  const frac = pos - i0;
  const data = reader.decoded(stream);
  const s0 = readSample(data, i0, bps, nOut);
  const s1 = readSample(data, i1, bps, nOut);
  const comps: number[] = [];
  for (let c = 0; c < nOut; c += 1) {
    const raw = s0[c]! * (1 - frac) + s1[c]! * frac;
    comps.push(decodeValue(raw, decode.length >= nOut * 2 ? decode : Array(nOut * 2).fill(0).flatMap(() => [0, 1]), range, c));
  }
  return comps;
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

function evaluateFunction(
  reader: PdfReader,
  fnObj: PdfObj | undefined,
  t: number,
  depth: number,
): number[] | undefined {
  if (depth > 12) return undefined;
  const resolved = reader.resolve(fnObj ?? null);
  if (isStream(resolved)) {
    const ftype = reader.num(resolved.dict.m.get('FunctionType'));
    if (ftype === 0) return evaluateFunction0(reader, resolved.dict, resolved, t);
    if (ftype === 2) return evaluateFunction2(reader, resolved.dict, t);
  }
  const fn = reader.dict(fnObj);
  if (fn === undefined) return undefined;
  const ftype = reader.num(fn.m.get('FunctionType'));
  if (ftype === 0) {
    const stream = reader.stream(fnObj);
    if (stream === undefined) return undefined;
    return evaluateFunction0(reader, fn, stream, t);
  }
  if (ftype === 2) return evaluateFunction2(reader, fn, t);
  if (ftype === 3) {
    const bounds = nums(reader, fn.m.get('Bounds'));
    const encode = nums(reader, fn.m.get('Encode'));
    const funcs = reader.array(fn.m.get('Functions'));
    const domain = nums(reader, fn.m.get('Domain'));
    const d0 = domain[0] ?? 0;
    const d1 = domain[1] ?? 1;
    const u = d1 === d0 ? 0 : clamp01((t - d0) / (d1 - d0));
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
    return evaluateFunction(reader, subFn, subT, depth + 1);
  }
  return undefined;
}

export interface AxialShadingPaint {
  readonly gradient: PdfLinearGradient;
}

export interface RadialShadingPaint {
  readonly gradient: PdfRadialGradient;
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