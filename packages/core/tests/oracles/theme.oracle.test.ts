import fc from 'fast-check';
import { oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { applyShade, applyTint, sanitizeCssColor } from '../../src/index.js';

interface ThemeColorHistory {
  readonly hex: string;
  readonly f1: number;
  readonly f2: number;
}

const arbHexByte = fc.integer({ min: 0, max: 255 }).map((n) => n.toString(16).padStart(2, '0').toUpperCase());
const arbRgbColor = fc.tuple(arbHexByte, arbHexByte, arbHexByte).map(([r, g, b]) => `${r}${g}${b}`);
const arbGrayColor = arbHexByte.map((b) => `${b}${b}${b}`);
const arbHexColor = fc.oneof({ weight: 4, arbitrary: arbRgbColor }, { weight: 1, arbitrary: arbGrayColor });

const arbThemeHistory: fc.Arbitrary<ThemeColorHistory> = fc
  .tuple(arbHexColor, fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
  .map(([hex, a, b]) => ({
    hex,
    f1: Math.min(a, b),
    f2: Math.max(a, b),
  }));

function parseChannels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hslLightness(hex: string): number {
  const [r, g, b] = parseChannels(hex);
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  return (max + min) / 2;
}

function toHex2(n: number): string {
  return n.toString(16).padStart(2, '0').toUpperCase();
}

function isValidHex6(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9A-F]{6}$/.test(s);
}

oracleProperty({
  id: 'theme.tint-and-shade-laws',
  owns: [
    'packages/core/src/formats/ooxml/theme.ts#applyTint',
    'packages/core/src/formats/ooxml/theme.ts#applyShade',
  ],
  law: {
    statement:
      'applyTint and applyShade produce valid #RRGGBB colors with [0,255] channels, map tint=00 to #ffffff and shade=00 to #000000, preserve identity at FF (within 8-bit HSL rounding), and preserve monotonic lightness ordering.',
    authority: 'ECMA-376 §20.1.2.3.34/35 (tint/shade) & core/src/formats/ooxml/theme.ts',
    limits: '8-bit integer channel rounding in RGB->HSL->RGB can introduce at most 1-2 LSB difference in edge cases.',
  },
  histories: {
    arbitrary: arbThemeHistory,
    runs: 150,
    fixedSeeds: [11, 2026],
  },
  model(plan) {
    return {
      inputHex: plan.hex,
      inputLightness: hslLightness(plan.hex),
    };
  },
  driver(plan, observe) {
    observe('tint00', applyTint(plan.hex, '00'));
    observe('shade00', applyShade(plan.hex, '00'));
    observe('tintFF', applyTint(plan.hex, 'FF'));
    observe('shadeFF', applyShade(plan.hex, 'FF'));
    observe('tintF1', applyTint(plan.hex, toHex2(plan.f1)));
    observe('tintF2', applyTint(plan.hex, toHex2(plan.f2)));
    observe('shadeF1', applyShade(plan.hex, toHex2(plan.f1)));
    observe('shadeF2', applyShade(plan.hex, toHex2(plan.f2)));
    observe('tintInvalidHex', applyTint('NOTHEX', '80'));
    observe('tintInvalidFactor', applyTint(plan.hex, 'ZZ'));
    observe('shadeInvalidHex', applyShade('NOTHEX', '80'));
    observe('shadeInvalidFactor', applyShade(plan.hex, 'ZZ'));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));

    for (const key of ['tint00', 'shade00', 'tintFF', 'shadeFF', 'tintF1', 'tintF2', 'shadeF1', 'shadeF2']) {
      const val = byCp.get(key);
      if (!isValidHex6(val) || sanitizeCssColor(`#${val}`) === undefined) {
        return violation(key, `Expected valid 6-digit hex, got ${JSON.stringify(val)}`, 'valid #RRGGBB output', {
          actual: val,
          expected: 'RRGGBB',
        });
      }
      const channels = parseChannels(val);
      if (channels.some((c) => !Number.isInteger(c) || c < 0 || c > 255)) {
        return violation(key, `Channel out of [0, 255]: ${JSON.stringify(channels)}`, 'channel bounds [0, 255]');
      }
    }

    const tint00 = byCp.get('tint00') as string;
    if (sanitizeCssColor(`#${tint00}`) !== '#ffffff') {
      return violation('tint00', `tint=00 produced ${tint00}`, 'tint=00 -> #ffffff', {
        actual: tint00,
        expected: 'FFFFFF',
      });
    }

    const shade00 = byCp.get('shade00') as string;
    if (sanitizeCssColor(`#${shade00}`) !== '#000000') {
      return violation('shade00', `shade=00 produced ${shade00}`, 'shade=00 -> #000000', {
        actual: shade00,
        expected: '000000',
      });
    }

    const tintFF = byCp.get('tintFF') as string;
    const shadeFF = byCp.get('shadeFF') as string;
    const inCh = parseChannels(plan.hex);
    for (const [label, outHex] of [
      ['tintFF', tintFF],
      ['shadeFF', shadeFF],
    ] as const) {
      const outCh = parseChannels(outHex);
      const maxDiff = Math.max(
        Math.abs(inCh[0] - outCh[0]),
        Math.abs(inCh[1] - outCh[1]),
        Math.abs(inCh[2] - outCh[2]),
      );
      if (maxDiff > 1) {
        return violation(label, `${label} drifted by ${maxDiff} LSB (${plan.hex} -> ${outHex})`, 'FF identity', {
          actual: outHex,
          expected: plan.hex,
        });
      }
    }

    // Monotonic lightness ordering (allow 1/255 tolerance for 8-bit channel rounding)
    const eps = 1 / 255 + 1e-9;
    const tintF1 = byCp.get('tintF1') as string;
    const tintF2 = byCp.get('tintF2') as string;
    if (hslLightness(tintF1) + eps < hslLightness(tintF2)) {
      return violation(
        'tintF1',
        `tint(${plan.f1})=${tintF1} is darker than tint(${plan.f2})=${tintF2}`,
        'monotonic tint lightness',
        { actual: hslLightness(tintF1), expected: `>= ${hslLightness(tintF2)}` },
      );
    }

    const shadeF1 = byCp.get('shadeF1') as string;
    const shadeF2 = byCp.get('shadeF2') as string;
    if (hslLightness(shadeF1) - eps > hslLightness(shadeF2)) {
      return violation(
        'shadeF1',
        `shade(${plan.f1})=${shadeF1} is brighter than shade(${plan.f2})=${shadeF2}`,
        'monotonic shade lightness',
        { actual: hslLightness(shadeF1), expected: `<= ${hslLightness(shadeF2)}` },
      );
    }

    for (const [cp, expected] of [
      ['tintInvalidHex', 'NOTHEX'],
      ['tintInvalidFactor', plan.hex],
      ['shadeInvalidHex', 'NOTHEX'],
      ['shadeInvalidFactor', plan.hex],
    ] as const) {
      const actual = byCp.get(cp);
      if (actual !== expected) {
        return violation(cp, `Expected fallback ${expected}, got ${JSON.stringify(actual)}`, 'invalid input passthrough', {
          actual,
          expected,
        });
      }
    }

    return pass;
  },
});
