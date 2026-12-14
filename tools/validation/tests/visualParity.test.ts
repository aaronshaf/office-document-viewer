import { describe, expect, it } from 'vitest';

import {
  comparePagePngSets,
  parseVisualParityArgv,
  ssimFloorFailures,
  type VisualDiffResult,
} from '../src/visual/runVisualDiff.js';
import {
  computeImageSsim,
  decodePngToRgba,
  encodeGrayscaleToPng,
  encodeRgbaToPng,
  renderDiffHeatmapPng,
  type RgbaImage,
} from '../src/visual/ssim.js';

function solidRgba(width: number, height: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = a;
  }
  return { width, height, data };
}

function gradientRgba(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = Math.round((x / Math.max(1, width - 1)) * 255);
      data[o + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function stripedRgba(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const on = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
      const v = on ? 240 : 30;
      const o = (y * width + x) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function addNoise(img: RgbaImage, amplitude: number): RgbaImage {
  const data = img.data.slice();
  for (let i = 0; i < data.length; i += 4) {
    const n = ((i / 4) % 7) - 3;
    const delta = Math.round((n / 3) * amplitude);
    data[i] = Math.max(0, Math.min(255, data[i]! + delta));
    data[i + 1] = Math.max(0, Math.min(255, data[i + 1]! + delta));
    data[i + 2] = Math.max(0, Math.min(255, data[i + 2]! + delta));
  }
  return { width: img.width, height: img.height, data };
}

describe('PNG codec round-trip', () => {
  const cases: { name: string; img: RgbaImage }[] = [
    { name: 'solid RGBA', img: solidRgba(16, 16, 40, 120, 200) },
    { name: 'gradient', img: gradientRgba(24, 18) },
    { name: 'striped', img: stripedRgba(20, 20) },
    { name: '1x1', img: solidRgba(1, 1, 255, 0, 0) },
  ];

  it.each(cases)('encodeRgbaToPng <-> decodePngToRgba preserves $name', ({ img }) => {
    const bytes = encodeRgbaToPng(img);
    const decoded = decodePngToRgba(bytes);
    expect(decoded.width).toBe(img.width);
    expect(decoded.height).toBe(img.height);
    expect(decoded.data).toEqual(img.data);
  });

  it('grayscale PNG round-trip', () => {
    const gray = new Uint8Array(8 * 6);
    for (let i = 0; i < gray.length; i++) gray[i] = (i * 17) % 256;
    const bytes = encodeGrayscaleToPng(8, 6, gray);
    const decoded = decodePngToRgba(bytes);
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(6);
    for (let i = 0; i < gray.length; i++) {
      expect(decoded.data[i * 4]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 1]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 2]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 3]).toBe(255);
    }
  });
});

describe('computeImageSsim laws', () => {
  const base = gradientRgba(32, 32);

  it('identity: identical images score 1.0 / 0 diff / 0 mae', () => {
    const s = computeImageSsim(base, base);
    expect(s.meanSsim).toBe(1);
    expect(s.pixelDiffRatio).toBe(0);
    expect(s.mae).toBe(0);
    expect(s.dimensionRatio).toBe(1);
  });

  it('symmetry: ssim(A,B) === ssim(B,A)', () => {
    const other = stripedRgba(32, 32);
    const ab = computeImageSsim(base, other);
    const ba = computeImageSsim(other, base);
    expect(ab.meanSsim).toBe(ba.meanSsim);
    expect(ab.pixelDiffRatio).toBe(ba.pixelDiffRatio);
    expect(ab.mae).toBe(ba.mae);
  });

  it('monotonicity: small noise > larger noise > inverted', () => {
    const small = addNoise(base, 3);
    const large = addNoise(base, 40);
    const inverted = solidRgba(32, 32, 0, 0, 0);
    const white = solidRgba(32, 32, 255, 255, 255);
    const sSmall = computeImageSsim(base, small).meanSsim;
    const sLarge = computeImageSsim(base, large).meanSsim;
    const sInverted = computeImageSsim(white, inverted).meanSsim;
    expect(sSmall).toBeGreaterThan(sLarge);
    expect(sLarge).toBeGreaterThan(sInverted);
    expect(sInverted).toBeLessThan(0.15);
  });

  it('aligns slightly different dimensions', () => {
    const small = gradientRgba(28, 30);
    const s = computeImageSsim(base, small);
    expect(s.dimensionRatio).toBeCloseTo((28 * 30) / (32 * 32), 5);
    expect(s.meanSsim).toBeGreaterThan(0.5);
    expect(s.meanSsim).toBeLessThan(1);
  });

  it('renderDiffHeatmapPng yields a decodable PNG', () => {
    const heat = renderDiffHeatmapPng(base, stripedRgba(32, 32));
    const decoded = decodePngToRgba(heat);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(32);
    expect(decoded.data.length).toBe(32 * 32 * 4);
  });
});

describe('visual diff SSIM wiring helpers', () => {
  it('comparePagePngSets returns per-page scores', () => {
    const a = encodeRgbaToPng(solidRgba(12, 12, 200, 200, 200));
    const b = encodeRgbaToPng(solidRgba(12, 12, 200, 200, 200));
    const scores = comparePagePngSets([a, b], [a, b]);
    expect(scores).toEqual([1, 1]);
  });

  it('parseVisualParityArgv reads --ssim-floor', () => {
    expect(parseVisualParityArgv(['--ssim-floor', '0.92'])).toEqual({ ssimFloor: 0.92 });
    expect(parseVisualParityArgv([])).toEqual({});
    expect(() => parseVisualParityArgv(['--ssim-floor', '1.2'])).toThrow(/\[0, 1\]/);
  });

  it('ssimFloorFailures flags pages under the floor', () => {
    const result = {
      rows: [{ label: 'doc.docx', pageSsim: [0.99, 0.8, 0.95] }],
    } as VisualDiffResult;
    expect(ssimFloorFailures(result, 0.85)).toEqual(['doc.docx page 2: SSIM 0.8 < floor 0.85']);
  });
});