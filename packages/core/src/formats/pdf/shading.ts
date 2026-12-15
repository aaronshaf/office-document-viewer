/**
 * PDF shading and function evaluation (ISO 32000-1 §7.10, §8.7.4.5.4).
 */
import { isStream, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import { resolveColorSpace, rgbToHex, type ColorSpace } from './colors.js';
import type { PdfGradientStop, PdfLinearGradient } from '../../ir/types.js';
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

/** Samples a Type 2 axial shading into a linear-gradient IR structure. */
export function sampleAxialShadingType2(
  reader: PdfReader,
  shading: PdfDict,
  colorSpace: ColorSpace,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): AxialShadingPaint | undefined {
  const coords = nums(reader, shading.m.get('Coords'));
  if (coords.length < 4) return undefined;
  const domain = nums(reader, shading.m.get('Domain'));
  const d0 = domain[0] ?? 0;
  const d1 = domain[1] ?? 1;
  const fnObj = shading.m.get('Function');
  const samples: PdfGradientStop[] = [];
  const sampleTs = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
  for (const frac of sampleTs) {
    const t = d0 + frac * (d1 - d0);
    const comps = evaluateFunction(reader, fnObj, t, 0);
    if (comps === undefined) continue;
    const rgb = colorSpace.toRgb(comps);
    samples.push({ offset: frac, color: rgbToHex(rgb) });
  }
  if (samples.length === 0) return undefined;
  const deduped: PdfGradientStop[] = [];
  for (const s of samples) {
    const last = deduped[deduped.length - 1];
    if (last !== undefined && last.color === s.color && last.offset === s.offset) continue;
    if (last !== undefined && last.color === s.color) continue;
    deduped.push(s);
  }
  return {
    gradient: {
      x1: Math.round(x1 * 1000) / 1000,
      y1: Math.round(y1 * 1000) / 1000,
      x2: Math.round(x2 * 1000) / 1000,
      y2: Math.round(y2 * 1000) / 1000,
      stops: deduped,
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