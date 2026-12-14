import fc from 'fast-check';
import { oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import {
  clampBorderEighths,
  eighthsOfPointToPt,
  emuToPt,
  halfPointsToPt,
  parseIntAttr,
  parseOnOffToken,
  parseToggleAttr,
  twipsToPt,
  type ToggleValue,
} from '../../src/formats/ooxml/units.js';
import { NS } from '../../src/xml/namespaces.js';
import type { XmlAttr, XmlElement } from '../../src/xml/parser.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEl(localName: string, attrs: readonly XmlAttr[], ns: string | null = NS.w): XmlElement {
  return {
    type: 'element',
    ns,
    localName,
    prefix: ns === NS.w ? 'w' : ns === NS.a ? 'a' : '',
    qname: ns === NS.w ? `w:${localName}` : ns === NS.a ? `a:${localName}` : localName,
    attrs,
    children: [],
  };
}

function makeAttr(localName: string, value: string, ns: string | null): XmlAttr {
  const prefix = ns === NS.w ? 'w' : ns === NS.a ? 'a' : '';
  return {
    ns,
    localName,
    prefix,
    qname: prefix === '' ? localName : `${prefix}:${localName}`,
    value,
  };
}

function caseMix(word: string, mask: number): string {
  return [...word].map((ch, i) => (((mask >> i) & 1) === 1 ? ch.toUpperCase() : ch)).join('');
}

const PAD_TOKENS = ['', ' ', '  ', '\t', '\n', '\r\n', ' \t '] as const;
const arbPad = fc.constantFrom(...PAD_TOKENS);
const arbFiniteNumber = fc.oneof(
  fc.constantFrom(0, -0, 1, -1, 2, -2, 8, 20, 96, 1440, 12700, 914400, -914400),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
);

// ---------------------------------------------------------------------------
// 1. Linear unit conversions: twipsToPt, halfPointsToPt, eighthsOfPointToPt, emuToPt
// ---------------------------------------------------------------------------

interface ConversionPlan {
  readonly value: number;
  readonly a: number;
  readonly b: number;
  readonly k: number;
}

const arbConversionPlan: fc.Arbitrary<ConversionPlan> = fc.record({
  value: arbFiniteNumber,
  a: fc.integer({ min: -100_000, max: 100_000 }),
  b: fc.integer({ min: -100_000, max: 100_000 }),
  k: fc.integer({ min: -5000, max: 5000 }),
});

oracleProperty({
  id: 'units.linear-conversions',
  owns: [
    'packages/core/src/formats/ooxml/units.ts#twipsToPt',
    'packages/core/src/formats/ooxml/units.ts#halfPointsToPt',
    'packages/core/src/formats/ooxml/units.ts#eighthsOfPointToPt',
    'packages/core/src/formats/ooxml/units.ts#emuToPt',
  ],
  law: {
    statement:
      'OOXML length converters satisfy exact ECMA-376 ratios (1pt = 20 twips = 2 half-points = 8 eighths = 12700 EMU; 1in = 72pt = 1440 twips = 914400 EMU), map 0 to 0, preserve sign, and are additive.',
    authority:
      'ECMA-376 Part 1 §17.18.23 (twips), §17.18.42 (half-points), §17.3.4 (eighths of a point), §20.1.2.1 (EMU).',
    limits: 'Finite IEEE-754 doubles in [-1e6, 1e6].',
  },
  histories: {
    arbitrary: arbConversionPlan,
    runs: 120,
    fixedSeeds: [11, 2026],
  },
  model(plan) {
    return {
      twipsExact: plan.value / 20,
      halfExact: plan.value / 2,
      eighthsExact: plan.value / 8,
      emuExact: plan.value / 12700,
    };
  },
  driver(plan, observe) {
    observe('twips', twipsToPt(plan.value));
    observe('twipsK', twipsToPt(plan.k * 20));
    observe('twipsInch', twipsToPt(1440));
    observe('twipsAdd', twipsToPt(plan.a + plan.b));
    observe('twipsAddParts', twipsToPt(plan.a) + twipsToPt(plan.b));

    observe('half', halfPointsToPt(plan.value));
    observe('halfK', halfPointsToPt(plan.k * 2));
    observe('halfOne', halfPointsToPt(1));
    observe('halfAdd', halfPointsToPt(plan.a + plan.b));
    observe('halfAddParts', halfPointsToPt(plan.a) + halfPointsToPt(plan.b));

    observe('eighths', eighthsOfPointToPt(plan.value));
    observe('eighthsK', eighthsOfPointToPt(plan.k * 8));
    observe('eighthsOne', eighthsOfPointToPt(1));
    observe('eighthsAdd', eighthsOfPointToPt(plan.a + plan.b));
    observe('eighthsAddParts', eighthsOfPointToPt(plan.a) + eighthsOfPointToPt(plan.b));

    observe('emu', emuToPt(plan.value));
    observe('emuK', emuToPt(plan.k * 12700));
    observe('emuInch', emuToPt(914400));
    observe('emuAdd', emuToPt(plan.a + plan.b));
    observe('emuAddParts', emuToPt(plan.a) + emuToPt(plan.b));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const get = (name: string): number => observations.find((o) => o.checkpoint === name)?.value as number;

    const checks: Array<[string, number, number]> = [
      ['twips', get('twips'), plan.value / 20],
      ['twipsK', get('twipsK'), plan.k],
      ['twipsInch', get('twipsInch'), 72],
      ['half', get('half'), plan.value / 2],
      ['halfK', get('halfK'), plan.k],
      ['halfOne', get('halfOne'), 0.5],
      ['eighths', get('eighths'), plan.value / 8],
      ['eighthsK', get('eighthsK'), plan.k],
      ['eighthsOne', get('eighthsOne'), 0.125],
      ['emu', get('emu'), plan.value / 12700],
      ['emuK', get('emuK'), plan.k],
      ['emuInch', get('emuInch'), 72],
    ];

    for (const [label, actual, expected] of checks) {
      if (actual !== expected) {
        return violation(label, `${label} returned ${actual}, expected ${expected}`, 'exact OOXML ratio', {
          actual,
          expected,
        });
      }
    }

    const additivePairs: Array<[string, string, number]> = [
      ['twipsAdd', 'twipsAddParts', 1e-9],
      ['halfAdd', 'halfAddParts', 1e-9],
      ['eighthsAdd', 'eighthsAddParts', 1e-9],
      ['emuAdd', 'emuAddParts', 1e-9],
    ];
    for (const [sumName, partsName, eps] of additivePairs) {
      const diff = Math.abs(get(sumName) - get(partsName));
      if (diff > eps) {
        return violation(sumName, `${sumName} deviated from additive sum by ${diff}`, 'linearity', {
          actual: get(sumName),
          expected: get(partsName),
        });
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// 2. clampBorderEighths
// ---------------------------------------------------------------------------

type BorderPlan =
  | { readonly region: 'negative'; readonly value: number }
  | { readonly region: 'zero'; readonly value: 0 }
  | { readonly region: 'belowMin'; readonly value: number }
  | { readonly region: 'inRange'; readonly value: number }
  | { readonly region: 'aboveMax'; readonly value: number };

const arbBorderPlan: fc.Arbitrary<BorderPlan> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.oneof(
      fc.constantFrom(-100, -2, -1, -0.5, -0.001),
      fc.double({ min: -1000, max: -1e-6, noNaN: true, noDefaultInfinity: true }),
    ).map((value): BorderPlan => ({ region: 'negative', value })),
  },
  {
    weight: 2,
    arbitrary: fc.constant<BorderPlan>({ region: 'zero', value: 0 }),
  },
  {
    weight: 2,
    arbitrary: fc.oneof(
      fc.constantFrom(0.001, 0.5, 1, 1.5, 1.999),
      fc.double({ min: 1e-6, max: 1.999999, noNaN: true, noDefaultInfinity: true }),
    ).map((value): BorderPlan => ({ region: 'belowMin', value })),
  },
  {
    weight: 3,
    arbitrary: fc.oneof(
      fc.constantFrom(2, 2.5, 4, 8, 12, 48, 95, 95.5, 96),
      fc.double({ min: 2, max: 96, noNaN: true, noDefaultInfinity: true }),
    ).map((value): BorderPlan => ({ region: 'inRange', value })),
  },
  {
    weight: 2,
    arbitrary: fc.oneof(
      fc.constantFrom(96.001, 97, 100, 255, 1000),
      fc.double({ min: 96.0001, max: 10000, noNaN: true, noDefaultInfinity: true }),
    ).map((value): BorderPlan => ({ region: 'aboveMax', value })),
  },
);

function expectedClampBorder(plan: BorderPlan): number {
  switch (plan.region) {
    case 'negative':
    case 'zero':
      return 0;
    case 'belowMin':
      return 2;
    case 'inRange':
      return plan.value;
    case 'aboveMax':
      return 96;
  }
}

oracleProperty({
  id: 'units.clamp-border-eighths',
  owns: ['packages/core/src/formats/ooxml/units.ts#clampBorderEighths'],
  law: {
    statement:
      'clampBorderEighths maps non-positive values (<= 0) to 0, strictly positive values < 2 to 2 (0.25pt), values in [2, 96] unchanged, and values > 96 to 96 (12pt). It is idempotent and monotonic.',
    authority: 'ECMA-376 Part 1 §17.3.4 (ST_EighthPointMeasure: minimum 2, maximum 96, 0 for none).',
    limits: 'Finite IEEE-754 numbers.',
  },
  histories: {
    arbitrary: arbBorderPlan,
    runs: 200,
    fixedSeeds: [7, 42, 2026],
  },
  model(plan) {
    return { region: plan.region, expected: expectedClampBorder(plan) };
  },
  driver(plan, observe) {
    const clamped = clampBorderEighths(plan.value);
    observe('clamped', clamped);
    observe('idempotent', clampBorderEighths(clamped));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'clamped')?.value as number;
    const idempotent = observations.find((o) => o.checkpoint === 'idempotent')?.value as number;
    const expected = expectedClampBorder(plan);
    if (actual !== expected) {
      return violation(
        'clamped',
        `clampBorderEighths(${plan.value}) = ${actual}, expected ${expected} (${plan.region})`,
        'ECMA-376 border clamp',
        { actual, expected },
      );
    }
    if (idempotent !== actual) {
      return violation(
        'idempotent',
        `clampBorderEighths is not idempotent on ${plan.value}: ${actual} -> ${idempotent}`,
        'idempotence',
        { actual: idempotent, expected: actual },
      );
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// 3. parseIntAttr
// ---------------------------------------------------------------------------

type IntAttrPlan =
  | { readonly kind: 'undefinedEl'; readonly localName: string; readonly useDefaultNs: boolean; readonly ns: string | null }
  | { readonly kind: 'missingAttr'; readonly localName: string; readonly useDefaultNs: boolean; readonly ns: string | null }
  | { readonly kind: 'defaultNsHit'; readonly localName: string; readonly raw: string; readonly expected: number | undefined }
  | { readonly kind: 'defaultNsFallbackToUnnamespaced'; readonly localName: string; readonly raw: string; readonly expected: number | undefined }
  | { readonly kind: 'namespacedBeatsUnnamespaced'; readonly localName: string; readonly ns: string; readonly nsVal: number; readonly bareVal: number }
  | { readonly kind: 'explicitNullNsHit'; readonly localName: string; readonly raw: string; readonly expected: number | undefined }
  | { readonly kind: 'explicitNullNsIgnoresNamespaced'; readonly localName: string; readonly nsVal: number }
  | { readonly kind: 'explicitCustomNsHit'; readonly localName: string; readonly raw: string; readonly expected: number | undefined }
  | { readonly kind: 'explicitCustomNsFallback'; readonly localName: string; readonly raw: string; readonly expected: number | undefined };

interface RawNumberSample {
  readonly raw: string;
  readonly expected: number | undefined;
}

const arbRawNumberSample: fc.Arbitrary<RawNumberSample> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.tuple(arbPad, fc.integer({ min: -500_000, max: 500_000 }), arbPad).map(([l, n, r]) => ({
      raw: `${l}${n}${r}`,
      expected: n,
    })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(
        fc.constantFrom(-1, 1),
        fc.integer({ min: 0, max: 1000 }),
        fc.integer({ min: 1, max: 999 }),
      )
      .map(([sign, intPart, fracPart]) => {
        const prefix = sign < 0 ? '-' : '';
        const raw = `${prefix}${intPart}.${fracPart}`;
        const truncated = sign < 0 ? (intPart === 0 ? -0 : -intPart) : intPart;
        return { raw, expected: truncated };
      }),
  },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom('abc', 'NaN', 'Infinity', '-Infinity', '+Infinity', '12px', '1e999', '-1e999', 'true', '--5')
      .map((raw) => ({ raw, expected: undefined })),
  },
);

const arbAttrName = fc.constantFrom('val', 'sz', 'w', 'before', 'after', 'gridSpan');

const arbIntAttrPlan: fc.Arbitrary<IntAttrPlan> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      localName: arbAttrName,
      useDefaultNs: fc.boolean(),
      ns: fc.constantFrom<string | null>(NS.w, NS.a, null),
    }).map((r): IntAttrPlan => ({ kind: 'undefinedEl', ...r })),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      localName: arbAttrName,
      useDefaultNs: fc.boolean(),
      ns: fc.constantFrom<string | null>(NS.w, NS.a, null),
    }).map((r): IntAttrPlan => ({ kind: 'missingAttr', ...r })),
  },
  {
    weight: 4,
    arbitrary: fc.record({ localName: arbAttrName, sample: arbRawNumberSample }).map(
      ({ localName, sample }): IntAttrPlan => ({
        kind: 'defaultNsHit',
        localName,
        raw: sample.raw,
        expected: sample.expected,
      }),
    ),
  },
  {
    weight: 3,
    arbitrary: fc.record({ localName: arbAttrName, sample: arbRawNumberSample }).map(
      ({ localName, sample }): IntAttrPlan => ({
        kind: 'defaultNsFallbackToUnnamespaced',
        localName,
        raw: sample.raw,
        expected: sample.expected,
      }),
    ),
  },
  {
    weight: 3,
    arbitrary: fc
      .record({
        localName: arbAttrName,
        ns: fc.constantFrom(NS.w, NS.a),
        nsVal: fc.integer({ min: -1000, max: 1000 }),
        bareVal: fc.integer({ min: -1000, max: 1000 }),
      })
      .filter((r) => r.nsVal !== r.bareVal)
      .map((r): IntAttrPlan => ({ kind: 'namespacedBeatsUnnamespaced', ...r })),
  },
  {
    weight: 3,
    arbitrary: fc.record({ localName: arbAttrName, sample: arbRawNumberSample }).map(
      ({ localName, sample }): IntAttrPlan => ({
        kind: 'explicitNullNsHit',
        localName,
        raw: sample.raw,
        expected: sample.expected,
      }),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.record({ localName: arbAttrName, nsVal: fc.integer({ min: 1, max: 500 }) }).map(
      (r): IntAttrPlan => ({ kind: 'explicitNullNsIgnoresNamespaced', ...r }),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.record({ localName: arbAttrName, sample: arbRawNumberSample }).map(
      ({ localName, sample }): IntAttrPlan => ({
        kind: 'explicitCustomNsHit',
        localName,
        raw: sample.raw,
        expected: sample.expected,
      }),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.record({ localName: arbAttrName, sample: arbRawNumberSample }).map(
      ({ localName, sample }): IntAttrPlan => ({
        kind: 'explicitCustomNsFallback',
        localName,
        raw: sample.raw,
        expected: sample.expected,
      }),
    ),
  },
);

function expectedIntAttr(plan: IntAttrPlan): number | undefined {
  switch (plan.kind) {
    case 'undefinedEl':
    case 'missingAttr':
    case 'explicitNullNsIgnoresNamespaced':
      return undefined;
    case 'namespacedBeatsUnnamespaced':
      return plan.nsVal;
    case 'defaultNsHit':
    case 'defaultNsFallbackToUnnamespaced':
    case 'explicitNullNsHit':
    case 'explicitCustomNsHit':
    case 'explicitCustomNsFallback':
      return plan.expected;
  }
}

oracleProperty({
  id: 'units.parse-int-attr',
  owns: ['packages/core/src/formats/ooxml/units.ts#parseIntAttr'],
  law: {
    statement:
      'parseIntAttr reads localName in the requested namespace (defaulting to NS.w), falling back to an unnamespaced attribute only when ns is non-null, returning Math.trunc(Number(raw)) for finite numbers and undefined when el/attribute is missing or non-finite.',
    authority: 'ECMA-376 OOXML integer attribute parsing & packages/core/src/formats/ooxml/units.ts#parseIntAttr.',
    limits: 'Finite numbers and non-finite/non-numeric strings; empty string coerces via Number("") === 0.',
  },
  histories: {
    arbitrary: arbIntAttrPlan,
    runs: 250,
    fixedSeeds: [13, 101, 2026],
  },
  model(plan) {
    return { kind: plan.kind, expected: expectedIntAttr(plan) };
  },
  driver(plan, observe) {
    let result: number | undefined;
    switch (plan.kind) {
      case 'undefinedEl':
        result = plan.useDefaultNs
          ? parseIntAttr(undefined, plan.localName)
          : parseIntAttr(undefined, plan.localName, plan.ns);
        break;
      case 'missingAttr': {
        const el = makeEl('p', [makeAttr('unrelated', '99', NS.w)]);
        result = plan.useDefaultNs
          ? parseIntAttr(el, plan.localName)
          : parseIntAttr(el, plan.localName, plan.ns);
        break;
      }
      case 'defaultNsHit': {
        // Also place a conflicting NS.a attribute to prove default ns is NS.w.
        const el = makeEl('sz', [
          makeAttr(plan.localName, '999999', NS.a),
          makeAttr(plan.localName, plan.raw, NS.w),
        ]);
        result = parseIntAttr(el, plan.localName);
        break;
      }
      case 'defaultNsFallbackToUnnamespaced': {
        const el = makeEl('sz', [
          makeAttr(plan.localName, '888888', NS.a),
          makeAttr(plan.localName, plan.raw, null),
        ]);
        result = parseIntAttr(el, plan.localName);
        break;
      }
      case 'namespacedBeatsUnnamespaced': {
        const el = makeEl('sz', [
          makeAttr(plan.localName, String(plan.bareVal), null),
          makeAttr(plan.localName, String(plan.nsVal), plan.ns),
        ]);
        result = parseIntAttr(el, plan.localName, plan.ns);
        break;
      }
      case 'explicitNullNsHit': {
        const el = makeEl('sz', [
          makeAttr(plan.localName, '777777', NS.w),
          makeAttr(plan.localName, plan.raw, null),
        ]);
        result = parseIntAttr(el, plan.localName, null);
        break;
      }
      case 'explicitNullNsIgnoresNamespaced': {
        // Track how many times attrs is read so the ns === null short-circuit is directly observable.
        let attrReads = 0;
        const attrs: readonly XmlAttr[] = [makeAttr(plan.localName, String(plan.nsVal), NS.w)];
        const el: XmlElement = {
          type: 'element',
          ns: NS.w,
          localName: 'sz',
          prefix: 'w',
          qname: 'w:sz',
          get attrs() {
            attrReads += 1;
            return attrs;
          },
          children: [],
        };
        result = parseIntAttr(el, plan.localName, null);
        observe('nullNsAttrReads', attrReads);
        break;
      }
      case 'explicitCustomNsHit': {
        const el = makeEl('off', [
          makeAttr(plan.localName, '666666', NS.w),
          makeAttr(plan.localName, plan.raw, NS.a),
        ], NS.a);
        result = parseIntAttr(el, plan.localName, NS.a);
        break;
      }
      case 'explicitCustomNsFallback': {
        const el = makeEl('off', [
          makeAttr(plan.localName, '666666', NS.w),
          makeAttr(plan.localName, plan.raw, null),
        ], NS.a);
        result = parseIntAttr(el, plan.localName, NS.a);
        break;
      }
    }
    observe('parsed', result);
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'parsed')?.value as number | undefined;
    const expected = expectedIntAttr(plan);
    const same =
      actual === undefined || expected === undefined
        ? actual === expected
        : actual === expected;
    if (!same) {
      return violation(
        'parsed',
        `parseIntAttr (${plan.kind}) returned ${String(actual)}, expected ${String(expected)}`,
        'parseIntAttr contract',
        { actual, expected },
      );
    }
    if (plan.kind === 'explicitNullNsIgnoresNamespaced') {
      const reads = observations.find((o) => o.checkpoint === 'nullNsAttrReads')?.value as number;
      if (reads !== 1) {
        return violation(
          'nullNsAttrReads',
          `parseIntAttr with ns=null scanned el.attrs ${reads} times, expected 1 (no redundant fallback lookup)`,
          'ns === null short-circuit',
          { actual: reads, expected: 1 },
        );
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// 4. parseOnOffToken
// ---------------------------------------------------------------------------

type OnOffPlan =
  | { readonly kind: 'truthy'; readonly token: '1' | 'true' | 'on'; readonly mask: number; readonly padL: string; readonly padR: string }
  | { readonly kind: 'falsy'; readonly token: '0' | 'false' | 'off'; readonly mask: number; readonly padL: string; readonly padR: string }
  | { readonly kind: 'invalid'; readonly raw: string };

const INVALID_ON_OFF_TOKENS = [
  '',
  ' ',
  '\t\n',
  'yes',
  'no',
  '2',
  '-1',
  '01',
  '10',
  'true1',
  'false0',
  'on ',
  'onx',
  'offx',
  't',
  'f',
  'null',
  'undefined',
  'inherit',
] as const;

const arbOnOffPlan: fc.Arbitrary<OnOffPlan> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .record({
        token: fc.constantFrom<'1' | 'true' | 'on'>('1', 'true', 'on'),
        mask: fc.integer({ min: 0, max: 31 }),
        padL: arbPad,
        padR: arbPad,
      })
      .map((r): OnOffPlan => ({ kind: 'truthy', ...r })),
  },
  {
    weight: 4,
    arbitrary: fc
      .record({
        token: fc.constantFrom<'0' | 'false' | 'off'>('0', 'false', 'off'),
        mask: fc.integer({ min: 0, max: 63 }),
        padL: arbPad,
        padR: arbPad,
      })
      .map((r): OnOffPlan => ({ kind: 'falsy', ...r })),
  },
  {
    weight: 3,
    arbitrary: fc
      .oneof(
        fc.constantFrom(...INVALID_ON_OFF_TOKENS.filter((t) => t.trim().toLowerCase() !== 'on')),
        fc
          .string({ minLength: 0, maxLength: 10 })
          .filter((s) => !['1', 'true', 'on', '0', 'false', 'off'].includes(s.trim().toLowerCase())),
      )
      .map((raw): OnOffPlan => ({ kind: 'invalid', raw })),
  },
);

function materializeOnOff(plan: OnOffPlan): string {
  if (plan.kind === 'invalid') return plan.raw;
  return `${plan.padL}${caseMix(plan.token, plan.mask)}${plan.padR}`;
}

function expectedOnOff(plan: OnOffPlan): boolean | null {
  if (plan.kind === 'truthy') return true;
  if (plan.kind === 'falsy') return false;
  return null;
}

oracleProperty({
  id: 'units.parse-on-off-token',
  owns: ['packages/core/src/formats/ooxml/units.ts#parseOnOffToken'],
  law: {
    statement:
      'parseOnOffToken trims surrounding whitespace, matches case-insensitively, maps 1/true/on to true, 0/false/off to false, and every other token to null.',
    authority: 'ECMA-376 Part 1 §22.9.2.13 (ST_OnOff).',
    limits: 'Arbitrary UTF-16 strings.',
  },
  histories: {
    arbitrary: arbOnOffPlan,
    runs: 250,
    fixedSeeds: [5, 88, 2026],
  },
  model(plan) {
    return { raw: materializeOnOff(plan), expected: expectedOnOff(plan) };
  },
  driver(plan, observe) {
    observe('token', parseOnOffToken(materializeOnOff(plan)));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'token')?.value as boolean | null;
    const expected = expectedOnOff(plan);
    if (actual !== expected) {
      return violation(
        'token',
        `parseOnOffToken(${JSON.stringify(materializeOnOff(plan))}) = ${String(actual)}, expected ${String(expected)}`,
        'ST_OnOff lexical table',
        { actual, expected },
      );
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// 5. parseToggleAttr
// ---------------------------------------------------------------------------

type TogglePlan =
  | { readonly kind: 'missingEl' }
  | { readonly kind: 'bareEl'; readonly hasOtherAttr: boolean }
  | { readonly kind: 'valAttr'; readonly ns: string | null; readonly onOff: OnOffPlan };

const arbTogglePlan: fc.Arbitrary<TogglePlan> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.constant<TogglePlan>({ kind: 'missingEl' }),
  },
  {
    weight: 2,
    arbitrary: fc.boolean().map((hasOtherAttr): TogglePlan => ({ kind: 'bareEl', hasOtherAttr })),
  },
  {
    weight: 6,
    arbitrary: fc
      .record({
        ns: fc.constantFrom<string | null>(NS.w, NS.a, null),
        onOff: arbOnOffPlan,
      })
      .map((r): TogglePlan => ({ kind: 'valAttr', ...r })),
  },
);

function expectedToggle(plan: TogglePlan): ToggleValue {
  switch (plan.kind) {
    case 'missingEl':
      return 'inherit';
    case 'bareEl':
      return 'on';
    case 'valAttr': {
      const parsed = expectedOnOff(plan.onOff);
      if (parsed === null) return 'inherit';
      return parsed ? 'on' : 'off';
    }
  }
}

oracleProperty({
  id: 'units.parse-toggle-attr',
  owns: ['packages/core/src/formats/ooxml/units.ts#parseToggleAttr'],
  law: {
    statement:
      'parseToggleAttr returns "inherit" for undefined elements, "on" for elements without a local "val" attribute, "on"/"off" for valid ST_OnOff val tokens, and "inherit" for unrecognized val tokens.',
    authority: 'ECMA-376 Part 1 §17.7.3 (CT_OnOff toggle properties).',
    limits: 'Single XML element with at most one val attribute.',
  },
  histories: {
    arbitrary: arbTogglePlan,
    runs: 250,
    fixedSeeds: [19, 77, 2026],
  },
  model(plan) {
    return { kind: plan.kind, expected: expectedToggle(plan) };
  },
  driver(plan, observe) {
    let el: XmlElement | undefined;
    if (plan.kind === 'missingEl') {
      el = undefined;
    } else if (plan.kind === 'bareEl') {
      el = makeEl('b', plan.hasOtherAttr ? [makeAttr('other', '0', NS.w)] : []);
    } else {
      el = makeEl('b', [makeAttr('val', materializeOnOff(plan.onOff), plan.ns)]);
    }
    observe('toggle', parseToggleAttr(el));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'toggle')?.value as ToggleValue;
    const expected = expectedToggle(plan);
    if (actual !== expected) {
      return violation(
        'toggle',
        `parseToggleAttr (${plan.kind}) returned ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
        'CT_OnOff toggle semantics',
        { actual, expected },
      );
    }
    return pass;
  },
});
