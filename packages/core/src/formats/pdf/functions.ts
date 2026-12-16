/**
 * PDF Function evaluation (ISO 32000-1 §7.10):
 * Type 0 (Sampled), Type 2 (Exponential Interpolation), Type 3 (Stitching), and Type 4 (PostScript Calculator).
 */
import { isStream, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import type { PdfReader } from './xref.js';

const MAX_FUNCTION_DEPTH = 16;
const MAX_TYPE0_INPUTS = 8;
const MAX_TYPE0_SAMPLES = 4_000_000;
const MAX_PS_NESTING = 32;
const MAX_PS_TOKENS = 65_536;
const MAX_PS_STACK = 1024;
const MAX_PS_STEPS = 100_000;

const VALID_BPS = new Set([1, 2, 4, 8, 12, 16, 24, 32]);

export interface PdfFunction {
  /** Number of input values (m). */
  readonly m: number;
  /** Number of output values (n). */
  readonly n: number;
  /** Evaluates the function at `inputs`, returning `n` clamped outputs or `undefined` on runtime failure. */
  evaluate(inputs: readonly number[]): number[] | undefined;
}

function clamp(v: number, a: number, b: number): number {
  const lo = a <= b ? a : b;
  const hi = a <= b ? b : a;
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clampOutputs(vals: number[], range: readonly number[], n: number): number[] {
  if (range.length < n * 2) return vals;
  const out = new Array<number>(n);
  for (let j = 0; j < n; j += 1) {
    out[j] = clamp(vals[j] ?? 0, range[j * 2]!, range[j * 2 + 1]!);
  }
  return out;
}

// ---------------------------------------------------------------- Type 0: Sampled (§7.10.2)

function readSampleNormalized(
  data: Uint8Array,
  sampleIndex: number,
  bps: number,
  nOut: number,
  out: number[],
): void {
  if (bps === 8) {
    const base = sampleIndex * nOut;
    for (let j = 0; j < nOut; j += 1) out[j] = (data[base + j] ?? 0) / 255;
    return;
  }
  if (bps === 16) {
    const base = sampleIndex * nOut * 2;
    for (let j = 0; j < nOut; j += 1) {
      const hi = data[base + j * 2] ?? 0;
      const lo = data[base + j * 2 + 1] ?? 0;
      out[j] = ((hi << 8) | lo) / 65535;
    }
    return;
  }
  if (bps === 24) {
    const base = sampleIndex * nOut * 3;
    for (let j = 0; j < nOut; j += 1) {
      const b0 = data[base + j * 3] ?? 0;
      const b1 = data[base + j * 3 + 1] ?? 0;
      const b2 = data[base + j * 3 + 2] ?? 0;
      out[j] = ((b0 << 16) | (b1 << 8) | b2) / 16777215;
    }
    return;
  }
  if (bps === 32) {
    const base = sampleIndex * nOut * 4;
    for (let j = 0; j < nOut; j += 1) {
      const b0 = data[base + j * 4] ?? 0;
      const b1 = data[base + j * 4 + 1] ?? 0;
      const b2 = data[base + j * 4 + 2] ?? 0;
      const b3 = data[base + j * 4 + 3] ?? 0;
      out[j] = (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0) / 4294967295;
    }
    return;
  }
  const maxVal = (1 << bps) - 1;
  for (let j = 0; j < nOut; j += 1) {
    let bitPos = (sampleIndex * nOut + j) * bps;
    let rem = bps;
    let val = 0;
    while (rem > 0) {
      const byteIdx = bitPos >> 3;
      const bitInByte = bitPos & 7;
      const avail = 8 - bitInByte;
      const take = Math.min(rem, avail);
      const byteVal = data[byteIdx] ?? 0;
      const shift = avail - take;
      const mask = (1 << take) - 1;
      val = (val << take) | ((byteVal >> shift) & mask);
      bitPos += take;
      rem -= take;
    }
    out[j] = val / maxVal;
  }
}

function parseType0(reader: PdfReader, dict: PdfDict, stream: PdfStream): PdfFunction | undefined {
  const domain = reader.numbers(dict.m.get('Domain'));
  const range = reader.numbers(dict.m.get('Range'));
  const sizeRaw = reader.numbers(dict.m.get('Size'));
  const bps = reader.num(dict.m.get('BitsPerSample'));
  if (bps === undefined || !VALID_BPS.has(bps)) return undefined;

  const m = Math.floor(domain.length / 2);
  const n = Math.floor(range.length / 2);
  if (m < 1 || m > MAX_TYPE0_INPUTS || n < 1 || sizeRaw.length < m) return undefined;

  const sizes = new Array<number>(m);
  const strides = new Array<number>(m);
  let totalSamples = 1;
  for (let i = 0; i < m; i += 1) {
    const s = Math.trunc(sizeRaw[i]!);
    if (!Number.isFinite(s) || s < 1) return undefined;
    strides[i] = totalSamples;
    totalSamples *= s;
    if (totalSamples > MAX_TYPE0_SAMPLES) return undefined;
    sizes[i] = s;
  }

  const encodeRaw = reader.numbers(dict.m.get('Encode'));
  const encode = new Array<number>(m * 2);
  for (let i = 0; i < m; i += 1) {
    encode[i * 2] = encodeRaw[i * 2] ?? 0;
    encode[i * 2 + 1] = encodeRaw[i * 2 + 1] ?? sizes[i]! - 1;
  }

  const decodeRaw = reader.numbers(dict.m.get('Decode'));
  const decode = new Array<number>(n * 2);
  for (let j = 0; j < n; j += 1) {
    decode[j * 2] = decodeRaw[j * 2] ?? range[j * 2]!;
    decode[j * 2 + 1] = decodeRaw[j * 2 + 1] ?? range[j * 2 + 1]!;
  }

  const data = reader.decoded(stream);
  const cornerCount = 1 << m;

  return {
    m,
    n,
    evaluate(inputs) {
      if (inputs.length < m) return undefined;
      const i0 = new Array<number>(m);
      const i1 = new Array<number>(m);
      const frac = new Array<number>(m);
      for (let i = 0; i < m; i += 1) {
        const d0 = domain[i * 2]!;
        const d1 = domain[i * 2 + 1]!;
        const x = clamp(inputs[i]!, d0, d1);
        const enc0 = encode[i * 2]!;
        const enc1 = encode[i * 2 + 1]!;
        const e = d1 === d0 ? enc0 : enc0 + ((x - d0) / (d1 - d0)) * (enc1 - enc0);
        const maxIdx = sizes[i]! - 1;
        const ec = clamp(e, 0, maxIdx);
        const lo = Math.floor(ec);
        const hi = Math.min(maxIdx, lo + 1);
        i0[i] = lo;
        i1[i] = hi;
        frac[i] = ec - lo;
      }

      const accum = new Array<number>(n).fill(0);
      const sampleBuf = new Array<number>(n).fill(0);
      for (let corner = 0; corner < cornerCount; corner += 1) {
        let weight = 1;
        let sampleIdx = 0;
        for (let i = 0; i < m; i += 1) {
          const useHi = ((corner >> i) & 1) !== 0;
          const w = useHi ? frac[i]! : 1 - frac[i]!;
          if (w === 0) {
            weight = 0;
            break;
          }
          weight *= w;
          sampleIdx += (useHi ? i1[i]! : i0[i]!) * strides[i]!;
        }
        if (weight === 0) continue;
        readSampleNormalized(data, sampleIdx, bps, n, sampleBuf);
        for (let j = 0; j < n; j += 1) {
          accum[j]! += weight * sampleBuf[j]!;
        }
      }

      const out = new Array<number>(n);
      for (let j = 0; j < n; j += 1) {
        const dec0 = decode[j * 2]!;
        const dec1 = decode[j * 2 + 1]!;
        const y = dec0 + accum[j]! * (dec1 - dec0);
        out[j] = clamp(y, range[j * 2]!, range[j * 2 + 1]!);
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- Type 2: Exponential (§7.10.3)

function parseType2(reader: PdfReader, dict: PdfDict): PdfFunction | undefined {
  const domain = reader.numbers(dict.m.get('Domain'));
  if (domain.length < 2) return undefined;
  const d0 = domain[0]!;
  const d1 = domain[1]!;

  const hasC0 = dict.m.has('C0');
  const hasC1 = dict.m.has('C1');
  const c0 = hasC0 ? reader.numbers(dict.m.get('C0')) : [0];
  const c1 = hasC1 ? reader.numbers(dict.m.get('C1')) : [1];
  const exponent = reader.num(dict.m.get('N')) ?? 1;
  const range = reader.numbers(dict.m.get('Range'));
  const n = range.length >= 2 ? Math.floor(range.length / 2) : Math.max(c0.length, c1.length, 1);

  return {
    m: 1,
    n,
    evaluate(inputs) {
      if (inputs.length < 1) return undefined;
      const x = clamp(inputs[0]!, d0, d1);
      const xN = exponent === 1 ? x : Math.pow(x, exponent);
      if (!Number.isFinite(xN)) return undefined;
      const out = new Array<number>(n);
      for (let j = 0; j < n; j += 1) {
        const a = c0[j] ?? 0;
        const b = c1[j] ?? 0;
        out[j] = a + xN * (b - a);
      }
      return range.length >= n * 2 ? clampOutputs(out, range, n) : out;
    },
  };
}

// ---------------------------------------------------------------- Type 3: Stitching (§7.10.4)

function parseType3(reader: PdfReader, dict: PdfDict, depth: number): PdfFunction | undefined {
  const domain = reader.numbers(dict.m.get('Domain'));
  if (domain.length < 2) return undefined;
  const d0 = domain[0]!;
  const d1 = domain[1]!;

  const rawFuncs = reader.array(dict.m.get('Functions'));
  if (rawFuncs === undefined || rawFuncs.length === 0) return undefined;
  const k = rawFuncs.length;

  const bounds = reader.numbers(dict.m.get('Bounds'));
  if (bounds.length < k - 1) return undefined;

  const encode = reader.numbers(dict.m.get('Encode'));
  if (encode.length < k * 2) return undefined;

  const subFuncs: PdfFunction[] = [];
  for (let i = 0; i < k; i += 1) {
    const sub = parsePdfFunction(reader, rawFuncs[i], depth + 1);
    if (sub === undefined || sub.m !== 1) return undefined;
    subFuncs.push(sub);
  }

  const range = reader.numbers(dict.m.get('Range'));
  const n = range.length >= 2 ? Math.floor(range.length / 2) : subFuncs[0]!.n;

  return {
    m: 1,
    n,
    evaluate(inputs) {
      if (inputs.length < 1) return undefined;
      const x = clamp(inputs[0]!, d0, d1);
      let idx = k - 1;
      for (let i = 0; i < k - 1; i += 1) {
        if (x < bounds[i]!) {
          idx = i;
          break;
        }
      }
      const lo = idx === 0 ? d0 : bounds[idx - 1]!;
      const hi = idx === k - 1 ? d1 : bounds[idx]!;
      const enc0 = encode[idx * 2]!;
      const enc1 = encode[idx * 2 + 1]!;
      const subX = hi === lo ? enc0 : enc0 + ((x - lo) / (hi - lo)) * (enc1 - enc0);
      const res = subFuncs[idx]!.evaluate([subX]);
      if (res === undefined) return undefined;
      return range.length >= n * 2 ? clampOutputs(res, range, n) : res;
    },
  };
}

// ---------------------------------------------------------------- Type 4: PostScript Calculator (§7.10.5)

type PsToken =
  | { readonly kind: 'num'; readonly v: number }
  | { readonly kind: 'bool'; readonly v: boolean }
  | { readonly kind: 'op'; readonly v: string }
  | { readonly kind: 'proc'; readonly v: readonly PsToken[] };

type PsVal = number | boolean | readonly PsToken[];

function isPsWhitespace(c: number): boolean {
  return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
}

function tokenizePsFunction(src: string): readonly PsToken[] | undefined {
  let pos = 0;
  let totalTokens = 0;

  const skipWsAndComments = (): void => {
    while (pos < src.length) {
      const c = src.charCodeAt(pos);
      if (isPsWhitespace(c)) {
        pos += 1;
      } else if (c === 0x25 /* % */) {
        while (pos < src.length) {
          const ch = src.charCodeAt(pos);
          if (ch === 10 || ch === 13) break;
          pos += 1;
        }
      } else {
        break;
      }
    }
  };

  const readProc = (nesting: number): readonly PsToken[] | undefined => {
    if (nesting > MAX_PS_NESTING || src[pos] !== '{') return undefined;
    pos += 1;
    const tokens: PsToken[] = [];
    for (;;) {
      skipWsAndComments();
      if (pos >= src.length) return undefined;
      const ch = src[pos];
      if (ch === '}') {
        pos += 1;
        return tokens;
      }
      if (ch === '{') {
        const inner = readProc(nesting + 1);
        if (inner === undefined) return undefined;
        totalTokens += 1;
        if (totalTokens > MAX_PS_TOKENS) return undefined;
        tokens.push({ kind: 'proc', v: inner });
        continue;
      }
      const start = pos;
      while (pos < src.length) {
        const cc = src.charCodeAt(pos);
        if (isPsWhitespace(cc) || cc === 0x7b /* { */ || cc === 0x7d /* } */ || cc === 0x25 /* % */) break;
        pos += 1;
      }
      const word = src.slice(start, pos);
      if (word.length === 0) return undefined;
      totalTokens += 1;
      if (totalTokens > MAX_PS_TOKENS) return undefined;
      if (word === 'true') tokens.push({ kind: 'bool', v: true });
      else if (word === 'false') tokens.push({ kind: 'bool', v: false });
      else {
        const num = Number(word);
        if (Number.isFinite(num)) tokens.push({ kind: 'num', v: num });
        else tokens.push({ kind: 'op', v: word });
      }
    }
  };

  skipWsAndComments();
  const top = readProc(0);
  if (top === undefined) return undefined;
  skipWsAndComments();
  if (pos < src.length) return undefined;
  return top;
}

function execPsTokens(tokens: readonly PsToken[], stack: PsVal[]): boolean {
  let steps = 0;

  const popNum = (): number | undefined => {
    const v = stack.pop();
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const popInt = (): number | undefined => {
    const v = popNum();
    return v !== undefined ? Math.trunc(v) : undefined;
  };
  const popVal = (): PsVal | undefined => (stack.length > 0 ? stack.pop() : undefined);
  const popProc = (): readonly PsToken[] | undefined => {
    const v = stack.pop();
    return Array.isArray(v) ? v : undefined;
  };
  const pushNum = (v: number): boolean => {
    if (!Number.isFinite(v) || stack.length >= MAX_PS_STACK) return false;
    stack.push(v);
    return true;
  };
  const pushVal = (v: PsVal): boolean => {
    if (stack.length >= MAX_PS_STACK) return false;
    stack.push(v);
    return true;
  };

  const run = (seq: readonly PsToken[]): boolean => {
    for (const tok of seq) {
      steps += 1;
      if (steps > MAX_PS_STEPS) return false;

      if (tok.kind === 'num' || tok.kind === 'bool' || tok.kind === 'proc') {
        if (!pushVal(tok.v)) return false;
        continue;
      }

      switch (tok.v) {
        // Arithmetic
        case 'add': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushNum(a + b)) return false;
          break;
        }
        case 'sub': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushNum(a - b)) return false;
          break;
        }
        case 'mul': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushNum(a * b)) return false;
          break;
        }
        case 'div': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || b === 0 || !pushNum(a / b)) return false;
          break;
        }
        case 'idiv': {
          const b = popInt();
          const a = popInt();
          if (a === undefined || b === undefined || b === 0 || !pushNum(Math.trunc(a / b))) return false;
          break;
        }
        case 'mod': {
          const b = popInt();
          const a = popInt();
          if (a === undefined || b === undefined || b === 0 || !pushNum(a % b)) return false;
          break;
        }
        case 'neg': {
          const a = popNum();
          if (a === undefined || !pushNum(-a)) return false;
          break;
        }
        case 'abs': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.abs(a))) return false;
          break;
        }
        case 'ceiling': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.ceil(a))) return false;
          break;
        }
        case 'floor': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.floor(a))) return false;
          break;
        }
        case 'round': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.floor(a + 0.5))) return false;
          break;
        }
        case 'truncate': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.trunc(a))) return false;
          break;
        }
        case 'sqrt': {
          const a = popNum();
          if (a === undefined || a < 0 || !pushNum(Math.sqrt(a))) return false;
          break;
        }
        case 'sin': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.sin((a * Math.PI) / 180))) return false;
          break;
        }
        case 'cos': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.cos((a * Math.PI) / 180))) return false;
          break;
        }
        case 'atan': {
          const den = popNum();
          const num = popNum();
          if (num === undefined || den === undefined || (num === 0 && den === 0)) return false;
          let deg = (Math.atan2(num, den) * 180) / Math.PI;
          if (deg < 0) deg += 360;
          if (!pushNum(deg)) return false;
          break;
        }
        case 'exp': {
          const exponent = popNum();
          const base = popNum();
          if (base === undefined || exponent === undefined || !pushNum(Math.pow(base, exponent))) return false;
          break;
        }
        case 'ln': {
          const a = popNum();
          if (a === undefined || a <= 0 || !pushNum(Math.log(a))) return false;
          break;
        }
        case 'log': {
          const a = popNum();
          if (a === undefined || a <= 0 || !pushNum(Math.log10(a))) return false;
          break;
        }
        case 'cvi': {
          const a = popNum();
          if (a === undefined || !pushNum(Math.trunc(a))) return false;
          break;
        }
        case 'cvr': {
          const a = popNum();
          if (a === undefined || !pushNum(a)) return false;
          break;
        }

        // Relational & boolean/bitwise
        case 'eq': {
          const b = popVal();
          const a = popVal();
          if (a === undefined || b === undefined || Array.isArray(a) || Array.isArray(b)) return false;
          if (!pushVal(a === b)) return false;
          break;
        }
        case 'ne': {
          const b = popVal();
          const a = popVal();
          if (a === undefined || b === undefined || Array.isArray(a) || Array.isArray(b)) return false;
          if (!pushVal(a !== b)) return false;
          break;
        }
        case 'gt': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushVal(a > b)) return false;
          break;
        }
        case 'ge': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushVal(a >= b)) return false;
          break;
        }
        case 'lt': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushVal(a < b)) return false;
          break;
        }
        case 'le': {
          const b = popNum();
          const a = popNum();
          if (a === undefined || b === undefined || !pushVal(a <= b)) return false;
          break;
        }
        case 'and': {
          const b = popVal();
          const a = popVal();
          if (typeof a === 'boolean' && typeof b === 'boolean') {
            if (!pushVal(a && b)) return false;
          } else if (typeof a === 'number' && typeof b === 'number') {
            if (!pushNum(Math.trunc(a) & Math.trunc(b))) return false;
          } else {
            return false;
          }
          break;
        }
        case 'or': {
          const b = popVal();
          const a = popVal();
          if (typeof a === 'boolean' && typeof b === 'boolean') {
            if (!pushVal(a || b)) return false;
          } else if (typeof a === 'number' && typeof b === 'number') {
            if (!pushNum(Math.trunc(a) | Math.trunc(b))) return false;
          } else {
            return false;
          }
          break;
        }
        case 'xor': {
          const b = popVal();
          const a = popVal();
          if (typeof a === 'boolean' && typeof b === 'boolean') {
            if (!pushVal(a !== b)) return false;
          } else if (typeof a === 'number' && typeof b === 'number') {
            if (!pushNum(Math.trunc(a) ^ Math.trunc(b))) return false;
          } else {
            return false;
          }
          break;
        }
        case 'not': {
          const a = popVal();
          if (typeof a === 'boolean') {
            if (!pushVal(!a)) return false;
          } else if (typeof a === 'number') {
            if (!pushNum(~Math.trunc(a))) return false;
          } else {
            return false;
          }
          break;
        }

        // Conditionals
        case 'if': {
          const proc = popProc();
          const cond = popVal();
          if (proc === undefined || typeof cond !== 'boolean') return false;
          if (cond && !run(proc)) return false;
          break;
        }
        case 'ifelse': {
          const procFalse = popProc();
          const procTrue = popProc();
          const cond = popVal();
          if (procTrue === undefined || procFalse === undefined || typeof cond !== 'boolean') return false;
          if (!run(cond ? procTrue : procFalse)) return false;
          break;
        }

        // Stack manipulation
        case 'pop': {
          if (stack.length === 0) return false;
          stack.pop();
          break;
        }
        case 'exch': {
          const b = popVal();
          const a = popVal();
          if (a === undefined || b === undefined) return false;
          stack.push(b, a);
          break;
        }
        case 'dup': {
          if (stack.length === 0) return false;
          if (!pushVal(stack[stack.length - 1]!)) return false;
          break;
        }
        case 'copy': {
          const n = popInt();
          if (n === undefined || n < 0 || stack.length < n || stack.length + n > MAX_PS_STACK) return false;
          if (n > 0) stack.push(...stack.slice(stack.length - n));
          break;
        }
        case 'index': {
          const n = popInt();
          if (n === undefined || n < 0 || stack.length <= n) return false;
          if (!pushVal(stack[stack.length - 1 - n]!)) return false;
          break;
        }
        case 'roll': {
          const j = popInt();
          const n = popInt();
          if (n === undefined || j === undefined || n < 0 || stack.length < n) return false;
          if (n === 0) break;
          const shift = ((j % n) + n) % n;
          if (shift !== 0) {
            const top = stack.splice(stack.length - n);
            stack.push(...top.slice(n - shift), ...top.slice(0, n - shift));
          }
          break;
        }

        default:
          return false;
      }
    }
    return true;
  };

  return run(tokens);
}

function parseType4(reader: PdfReader, dict: PdfDict, stream: PdfStream): PdfFunction | undefined {
  const domain = reader.numbers(dict.m.get('Domain'));
  const range = reader.numbers(dict.m.get('Range'));
  const m = Math.floor(domain.length / 2);
  const n = Math.floor(range.length / 2);
  if (m < 1 || n < 1) return undefined;

  const src = new TextDecoder('latin1').decode(reader.decoded(stream));
  const tokens = tokenizePsFunction(src);
  if (tokens === undefined) return undefined;

  return {
    m,
    n,
    evaluate(inputs) {
      if (inputs.length < m) return undefined;
      const stack: PsVal[] = new Array<PsVal>(m);
      for (let i = 0; i < m; i += 1) {
        stack[i] = clamp(inputs[i]!, domain[i * 2]!, domain[i * 2 + 1]!);
      }
      if (!execPsTokens(tokens, stack) || stack.length < n) return undefined;
      const out = new Array<number>(n);
      const base = stack.length - n;
      for (let j = 0; j < n; j += 1) {
        const v = stack[base + j];
        if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
        out[j] = clamp(v, range[j * 2]!, range[j * 2 + 1]!);
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- public API

/**
 * Parses a PDF Function dictionary or stream (ISO 32000-1 §7.10) into a reusable evaluator.
 * Returns `undefined` if the function is missing, unsupported, malformed, or exceeds safety bounds.
 */
export function parsePdfFunction(
  reader: PdfReader,
  obj: PdfObj | undefined,
  depth = 0,
): PdfFunction | undefined {
  if (depth > MAX_FUNCTION_DEPTH) return undefined;
  const resolved = reader.resolve(obj ?? null);
  const stream = isStream(resolved) ? resolved : reader.stream(obj);
  const dict = stream?.dict ?? reader.dict(resolved);
  if (dict === undefined) return undefined;

  const ftype = reader.num(dict.m.get('FunctionType'));
  switch (ftype) {
    case 0:
      return stream !== undefined ? parseType0(reader, dict, stream) : undefined;
    case 2:
      return parseType2(reader, dict);
    case 3:
      return parseType3(reader, dict, depth);
    case 4:
      return stream !== undefined ? parseType4(reader, dict, stream) : undefined;
    default:
      return undefined;
  }
}

/**
 * Convenience helper that parses and evaluates a PDF Function in one call.
 */
export function evaluatePdfFunction(
  reader: PdfReader,
  obj: PdfObj | undefined,
  inputs: readonly number[],
  depth = 0,
): number[] | undefined {
  return parsePdfFunction(reader, obj, depth)?.evaluate(inputs);
}
