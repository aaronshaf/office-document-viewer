import { describe, expect, it } from 'vitest';
import { DiagnosticCollector } from '../src/diagnostics.js';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import { resolveColorSpace, rgbToHex } from '../src/formats/pdf/colors.js';
import { evaluatePdfFunction, parsePdfFunction } from '../src/formats/pdf/functions.js';
import { PdfReader, findPdfHeader } from '../src/formats/pdf/xref.js';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
};

type ObjBody = string | { dict: string; data: Uint8Array | string };

function buildPdfBytes(objects: Readonly<Record<number, ObjBody>>): Uint8Array {
  const chunks: Uint8Array[] = [enc('%PDF-1.7\n')];
  let len = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const [numStr, body] of Object.entries(objects)) {
    const n = Number(numStr);
    offsets.set(n, len);
    const piece =
      typeof body === 'string'
        ? enc(`${n} 0 obj\n${body}\nendobj\n`)
        : (() => {
            const data = typeof body.data === 'string' ? enc(body.data) : body.data;
            return cat(
              enc(`${n} 0 obj\n<< ${body.dict} /Length ${data.length} >>\nstream\n`),
              data,
              enc('\nendstream\nendobj\n'),
            );
          })();
    chunks.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys(), 1);
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref += off === undefined ? '0000000000 00000 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function buildReader(objects: Readonly<Record<number, ObjBody>>): PdfReader {
  const bytes = buildPdfBytes(objects);
  const reader = new PdfReader(bytes, findPdfHeader(bytes)!, new DiagnosticCollector());
  reader.loadXref();
  return reader;
}

describe('ISO 32000-1 §7.10 PDF Functions', () => {
  describe('Type 2 (Exponential Interpolation, §7.10.3)', () => {
    it('uses default C0=[0] and C1=[1], clamps Domain and optional Range', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: '<< /FunctionType 2 /Domain [0 1] /N 2 >>',
        3: '<< /FunctionType 2 /Domain [0.2 0.8] /C0 [0 10] /C1 [10 20] /N 1 /Range [3 7 10 15] >>',
      });
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [-0.5])).toEqual([0]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.5])).toEqual([0.25]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [1.5])).toEqual([1]);

      // x clamped to [0.2, 0.8], y0 = 0 + x*10 clamped to [3,7], y1 = 10 + x*10 clamped to [10,15]
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0])).toEqual([3, 12]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0.5])).toEqual([5, 15]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [1])).toEqual([7, 15]);
    });

    it('supports N=0 and rejects non-finite x^N safely', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: '<< /FunctionType 2 /Domain [0 1] /C0 [0.2] /C1 [0.9] /N 0 >>',
        3: '<< /FunctionType 2 /Domain [-1 1] /N 0.5 >>',
      });
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0])![0]).toBeCloseTo(0.9, 6);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [-0.5])).toBeUndefined();
    });
  });

  describe('Type 0 (Sampled, §7.10.2)', () => {
    it('evaluates 1D linear interpolation across 1, 2, 4, 8, 12, 16, 24, 32 BitsPerSample', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        // 1-bit: 2 samples [0, 1] -> byte 0x80? Wait: sample 0 = 0, sample 1 = 1 -> 0b01000000 = 0x40
        2: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 100] /Size [2] /BitsPerSample 1', data: new Uint8Array([0x40]) },
        // 2-bit: 2 samples [1 (01), 3 (11)] -> 0b01110000 = 0x70 -> [1/3*100, 100]
        3: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 90] /Size [2] /BitsPerSample 2', data: new Uint8Array([0x70]) },
        // 4-bit: 3 samples [0, 5, 15] -> 0x05, 0xf0
        4: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 15] /Size [3] /BitsPerSample 4', data: new Uint8Array([0x05, 0xf0]) },
        // 8-bit: 2 samples, 2 outputs: [0, 255], [255, 0]
        5: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 1 0 1] /Size [2] /BitsPerSample 8', data: new Uint8Array([0, 255, 255, 0]) },
        // 12-bit: 2 samples [0x000, 0xfff] -> 0x00, 0x0f, 0xff
        6: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 10] /Size [2] /BitsPerSample 12', data: new Uint8Array([0x00, 0x0f, 0xff]) },
        // 16-bit: 2 samples [0x0000, 0xffff]
        7: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 10] /Size [2] /BitsPerSample 16', data: new Uint8Array([0, 0, 0xff, 0xff]) },
        // 24-bit: 2 samples [0x000000, 0xffffff]
        8: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 10] /Size [2] /BitsPerSample 24', data: new Uint8Array([0, 0, 0, 0xff, 0xff, 0xff]) },
        // 32-bit: 2 samples [0x00000000, 0xffffffff]
        9: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 10] /Size [2] /BitsPerSample 32', data: new Uint8Array([0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]) },
      });

      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.5])![0]).toBeCloseTo(50, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0])![0]).toBeCloseTo(30, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [1])![0]).toBeCloseTo(90, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [0.5])![0]).toBeCloseTo(5, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [0.75])![0]).toBeCloseTo(10, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 5, g: 0 }, [0.25])).toEqual([0.25, 0.75]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 6, g: 0 }, [0.5])![0]).toBeCloseTo(5, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 7, g: 0 }, [0.5])![0]).toBeCloseTo(5, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 8, g: 0 }, [0.5])![0]).toBeCloseTo(5, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 9, g: 0 }, [0.5])![0]).toBeCloseTo(5, 5);
    });

    it('performs 2D multilinear interpolation with first input varying fastest (§7.10.2)', () => {
      // Size = [3, 2]: (x0=0,x1=0)=0, (1,0)=30, (2,0)=60, (0,1)=120, (1,1)=150, (2,1)=240
      const samples = new Uint8Array([0, 30, 60, 120, 150, 240]);
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: {
          dict: '/FunctionType 0 /Domain [0 1 0 1] /Range [0 255] /Size [3 2] /BitsPerSample 8 /Decode [0 255]',
          data: samples,
        },
      });
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.5, 0])![0]).toBeCloseTo(30, 5);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0, 1])![0]).toBeCloseTo(120, 5);
      // (0.5, 0.5) = avg(30, 150) = 90
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.5, 0.5])![0]).toBeCloseTo(90, 5);
      // (0.75, 0.5): x0=1.5 -> between 1 and 2; x1=0.5 -> between 0 and 1 -> avg(45, 195) = 120
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.75, 0.5])![0]).toBeCloseTo(120, 5);
    });

    it('rejects invalid BitsPerSample and oversized tables safely', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 1] /Size [2] /BitsPerSample 3', data: new Uint8Array([0]) },
        3: { dict: '/FunctionType 0 /Domain [0 1] /Range [0 1] /Size [10000000] /BitsPerSample 8', data: new Uint8Array([0]) },
      });
      expect(parsePdfFunction(r, { t: 'ref', n: 2, g: 0 })).toBeUndefined();
      expect(parsePdfFunction(r, { t: 'ref', n: 3, g: 0 })).toBeUndefined();
    });
  });

  describe('Type 3 (Stitching, §7.10.4)', () => {
    it('selects subdomain by Bounds, maps through Encode, and clamps optional Range', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: '<< /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [0.5] /N 1 >>',
        3: '<< /FunctionType 2 /Domain [0 1] /C0 [0.5] /C1 [1] /N 1 >>',
        4: '<< /FunctionType 3 /Domain [0 10] /Functions [2 0 R 3 0 R] /Bounds [4] /Encode [0 1 1 0] /Range [0.1 0.9] >>',
      });
      // [0, 4) -> fn2 with [0,1] -> x=2 gives 0.5 -> 0.25
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [2])![0]).toBeCloseTo(0.25, 5);
      // [4, 10] -> fn3 with reversed Encode [1,0] -> x=4 maps to 1 (fn3(1)=1 clamped to 0.9)
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [4])![0]).toBeCloseTo(0.9, 5);
      // x=10 maps to 0 -> fn3(0)=0.5
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [10])![0]).toBeCloseTo(0.5, 5);
      // x=0 -> fn2(0)=0 clamped to 0.1
      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [0])![0]).toBeCloseTo(0.1, 5);
    });

    it('breaks cyclic Type 3 self-references cleanly', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: '<< /FunctionType 3 /Domain [0 1] /Functions [2 0 R] /Bounds [] /Encode [0 1] >>',
      });
      expect(parsePdfFunction(r, { t: 'ref', n: 2, g: 0 })).toBeUndefined();
    });
  });

  describe('Type 4 (PostScript Calculator, §7.10.5)', () => {
    it('evaluates arithmetic, trig, conditionals, and stack operators (including roll)', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        // Simple 1->3 CMYK tint transform: { dup 0.5 mul exch 1 exch sub 0 }
        2: {
          dict: '/FunctionType 4 /Domain [0 1] /Range [0 1 0 1 0 1]',
          data: '{ % comment\n dup 0.5 mul exch 1 exch sub 0 }',
        },
        // Exercises roll, index, copy, pop, ifelse, atan, exp, sin, cos, round, idiv, mod, bitwise
        3: {
          dict: '/FunctionType 4 /Domain [0 1 0 1] /Range [-100 1000 -100 1000]',
          data: `{
            dup 0.5 gt { 2 3 exp } { 90 sin 0 cos add } ifelse
            3 1 roll % moves top to bottom of top 3
            pop pop
            1 1 atan % 45 deg
          }`,
        },
        // Verify roll direction: [10 20 30] 3 1 roll -> [30 10 20] -> pop -> [30 10]
        4: {
          dict: '/FunctionType 4 /Domain [0 1] /Range [0 100 0 100]',
          data: '{ pop 10 20 30 3 1 roll pop }',
        },
        // Verify negative roll: [10 20 30] 3 -1 roll -> [20 30 10] -> pop -> [20 30]
        5: {
          dict: '/FunctionType 4 /Domain [0 1] /Range [0 100 0 100]',
          data: '{ pop 10 20 30 3 -1 roll pop }',
        },
        // Verify arithmetic/trig/logic/stack ops
        6: {
          dict: '/FunctionType 4 /Domain [0 10] /Range [-100 1000 -100 1000 -100 1000 -100 1000]',
          data: `{
            pop
            7 3 idiv 7 3 mod add % 2 + 1 = 3
            -3.5 round           % floor(-3.0) = -3
            100 log 2.718281828 ln add % 2 + 1 = 3
            5 3 and 5 3 xor add  % 1 + 6 = 7
          }`,
        },
      });

      const out2 = evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.4])!;
      expect(out2[0]).toBeCloseTo(0.2, 5);
      expect(out2[1]).toBeCloseTo(0.6, 5);
      expect(out2[2]).toBe(0);

      const out3a = evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0.2, 0.8])!;
      expect(out3a[0]).toBeCloseTo(8, 5);
      expect(out3a[1]).toBeCloseTo(45, 5);

      const out3b = evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0.2, 0.2])!;
      expect(out3b[0]).toBeCloseTo(2, 5);
      expect(out3b[1]).toBeCloseTo(45, 5);

      expect(evaluatePdfFunction(r, { t: 'ref', n: 4, g: 0 }, [0])).toEqual([30, 10]);
      expect(evaluatePdfFunction(r, { t: 'ref', n: 5, g: 0 }, [0])).toEqual([20, 30]);

      const out6 = evaluatePdfFunction(r, { t: 'ref', n: 6, g: 0 }, [0])!;
      expect(out6[0]).toBeCloseTo(3, 5);
      expect(out6[1]).toBeCloseTo(-3, 5);
      expect(out6[2]).toBeCloseTo(3, 5);
      expect(out6[3]).toBeCloseTo(7, 5);
    });

    it('returns undefined on division by zero or stack underflow', () => {
      const r = buildReader({
        1: '<< /Type /Catalog >>',
        2: { dict: '/FunctionType 4 /Domain [0 1] /Range [0 1]', data: '{ 0 div }' },
        3: { dict: '/FunctionType 4 /Domain [0 1] /Range [0 1]', data: '{ pop pop }' },
      });
      expect(evaluatePdfFunction(r, { t: 'ref', n: 2, g: 0 }, [0.5])).toBeUndefined();
      expect(evaluatePdfFunction(r, { t: 'ref', n: 3, g: 0 }, [0.5])).toBeUndefined();
    });
  });
});

describe('ISO 32000-1 §8.6.5.4 Lab, §8.6.6.4 Separation, §8.6.6.5 DeviceN', () => {
  it('evaluates PANTONE 7527 C Separation over D50 Lab (zenodo-7890925 cover)', () => {
    const r = buildReader({
      1: '<< /Type /Catalog >>',
      2: '[/Lab << /BlackPoint [0 0 0] /Range [-128 127 -128 127] /WhitePoint [0.964203 1 0.824905] >>]',
      3: '[/Separation /PANTONE#207527#20C 2 0 R << /C0 [100 0 0] /C1 [84.3137 0 7] /Domain [0 1] /FunctionType 2 /N 1 /Range [0 100 -128 127 -128 127] >>]',
      4: '[/Separation /PANTONE#20871#20C 2 0 R << /C0 [100 0 0] /C1 [50.1961 2 24] /Domain [0 1] /FunctionType 2 /N 1 /Range [0 100 -128 127 -128 127] >>]',
    });
    const csCover = resolveColorSpace(r, { t: 'ref', n: 3, g: 0 });
    expect(csCover.name).toBe('Separation');
    // At tint=1 -> Lab(84.3137, 0, 7) -> warm cream (~#d7d2c5), never black!
    const coverRgb = csCover.toRgb([1]);
    expect(rgbToHex(coverRgb)).toBe('#d7d2c5');
    // At tint=0 -> Lab(100, 0, 0) -> pure white
    expect(rgbToHex(csCover.toRgb([0]))).toBe('#ffffff');

    const csGold = resolveColorSpace(r, { t: 'ref', n: 4, g: 0 });
    expect(rgbToHex(csGold.toRgb([1]))).toBe('#85754e');
  });

  it('handles Lab Range clamping, D65 vs D50 WhitePoint, and Indexed over Lab', () => {
    const r = buildReader({
      1: '<< /Type /Catalog >>',
      2: '[/Lab << /WhitePoint [0.95047 1 1.08883] /Range [-50 50 -50 50] >>]',
      3: '[/Lab << /WhitePoint [0.9642 1 0.8249] /Range [-128 127 -128 127] >>]',
      4: '[/Indexed 3 0 R 1 <FF8080 008080>]',
    });
    const labD65 = resolveColorSpace(r, { t: 'ref', n: 2, g: 0 });
    // L=100, a=0, b=0 must yield white under D65 WhitePoint too
    expect(labD65.toRgb([100, 0, 0])).toEqual([255, 255, 255]);
    // Range clamping: a=120 clamped to 50 gives same result as a=50
    expect(labD65.toRgb([50, 120, 0])).toEqual(labD65.toRgb([50, 50, 0]));
    expect(labD65.toRgb([50, -120, 0])).toEqual(labD65.toRgb([50, -50, 0]));

    const idxLab = resolveColorSpace(r, { t: 'ref', n: 4, g: 0 });
    // Index 0: L=100, a=0.5, b=0.5 -> white
    expect(idxLab.toRgb([0])).toEqual([255, 255, 255]);
    // Index 1: L=0 -> black
    expect(idxLab.toRgb([1])).toEqual([0, 0, 0]);
  });

  it('handles Separation /None, /All, and missing/invalid tintTransform fallback', () => {
    const r = buildReader({
      1: '<< /Type /Catalog >>',
      2: '[/Separation /None /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 0 0 0] /N 1 >>]',
      3: '[/Separation /All /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 1 1 1] /N 1 >>]',
      4: '[/Separation /Broken /DeviceRGB null]',
    });
    expect(resolveColorSpace(r, { t: 'ref', n: 2, g: 0 }).toRgb([1])).toEqual([255, 255, 255]);
    expect(resolveColorSpace(r, { t: 'ref', n: 3, g: 0 }).toRgb([1])).toEqual([0, 0, 0]);
    expect(resolveColorSpace(r, { t: 'ref', n: 3, g: 0 }).toRgb([0])).toEqual([255, 255, 255]);
    expect(resolveColorSpace(r, { t: 'ref', n: 4, g: 0 }).toRgb([0.5])).toEqual([128, 128, 128]);
  });

  it('evaluates DeviceN tintTransform (Type 4 and Type 0) and /None fallback', () => {
    const r = buildReader({
      1: '<< /Type /Catalog >>',
      // 2-colorant DeviceN -> DeviceRGB via Type 4: R = 1 - c0, G = 1 - c1, B = 1 - 0.5*(c0 + c1)
      2: {
        dict: '/FunctionType 4 /Domain [0 1 0 1] /Range [0 1 0 1 0 1]',
        data: '{ 2 copy add 0.5 mul 1 exch sub 3 1 roll 1 exch sub 3 1 roll 1 exch sub 3 1 roll }',
      },
      3: '[/DeviceN [/SpotA /SpotB] /DeviceRGB 2 0 R]',
      4: '[/DeviceN [/None /None] /DeviceCMYK 2 0 R]',
      5: '[/DeviceN [/Cyan /Magenta] /DeviceCMYK null]',
      // 2-colorant DeviceN -> DeviceCMYK via Type 0 (2x2 LUT)
      6: {
        dict: '/FunctionType 0 /Domain [0 1 0 1] /Range [0 1 0 1 0 1 0 1] /Size [2 2] /BitsPerSample 8',
        data: new Uint8Array([
          0, 0, 0, 0,     // (0,0) -> white
          255, 0, 0, 0,   // (1,0) -> cyan
          0, 255, 0, 0,   // (0,1) -> magenta
          255, 255, 0, 0, // (1,1) -> blue (C+M)
        ]),
      },
      7: '[/DeviceN [/SpotC /SpotM] /DeviceCMYK 6 0 R]',
    });
    const cs = resolveColorSpace(r, { t: 'ref', n: 3, g: 0 });
    expect(cs.n).toBe(2);
    // [1, 0] -> R=0, G=1, B=0.5 -> #00ff80
    expect(rgbToHex(cs.toRgb([1, 0]))).toBe('#00ff80');
    // [0, 0] -> white
    expect(rgbToHex(cs.toRgb([0, 0]))).toBe('#ffffff');

    const csType0 = resolveColorSpace(r, { t: 'ref', n: 7, g: 0 });
    expect(rgbToHex(csType0.toRgb([1, 0]))).toBe('#00ffff');
    expect(rgbToHex(csType0.toRgb([0, 1]))).toBe('#ff00ff');
    expect(rgbToHex(csType0.toRgb([1, 1]))).toBe('#0000ff');

    const csNone = resolveColorSpace(r, { t: 'ref', n: 4, g: 0 });
    expect(csNone.toRgb([1, 1])).toEqual([255, 255, 255]);

    const csFallback = resolveColorSpace(r, { t: 'ref', n: 5, g: 0 });
    expect(csFallback.toRgb([1, 1])).toEqual([0, 0, 0]);
  });

  it('parses full PDF pages using Separation(Lab) and DeviceN(Type 4) fills', () => {
    const content = '/CS1 cs 1 scn 0 0 100 100 re f /CS2 cs 1 1 scn 10 10 50 50 re f';
    const pdf = buildPdfBytes({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ColorSpace << /CS1 5 0 R /CS2 7 0 R >> >> /Contents 4 0 R >>',
      4: { dict: '', data: content },
      5: '[/Separation /PANTONE#207527#20C 6 0 R << /FunctionType 2 /Domain [0 1] /C0 [100 0 0] /C1 [84.3137 0 7] /N 1 /Range [0 100 -128 127 -128 127] >>]',
      6: '[/Lab << /WhitePoint [0.964203 1 0.824905] /Range [-128 127 -128 127] >>]',
      7: '[/DeviceN [/Red /Blue] /DeviceRGB 8 0 R]',
      8: {
        dict: '/FunctionType 4 /Domain [0 1 0 1] /Range [0 1 0 1 0 1]',
        data: '{ 0 exch }',
      },
    });
    const doc = parsePdf(pdf) as PdfDocumentIR;
    expect(doc.pages[0]!.paths.map((p) => p.fill)).toEqual(['#d7d2c5', '#ff00ff']);
  });
});
