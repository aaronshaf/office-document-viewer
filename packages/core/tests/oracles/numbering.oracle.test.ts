import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import {
  EMPTY_NUMBERING,
  formatNumber,
  normalizeBullet,
  NumberingState,
  parseNumbering,
  type NumberingDefinitions,
} from '../../src/index.js';

interface NumberingStep {
  readonly numId: '1' | '2';
  readonly level: number;
}

const NUM_FMTS = ['decimal', 'lowerLetter', 'upperLetter', 'lowerRoman', 'upperRoman'] as const;

function makeTestDefinitions(): NumberingDefinitions {
  const levels1 = new Map<number, {
    readonly ilvl: number;
    readonly start: number;
    readonly numFmt: string;
    readonly lvlText: string;
    readonly isLgl: boolean;
    readonly suff: 'tab';
    readonly pPr: Record<string, never>;
    readonly rPr: Record<string, never>;
  }>();
  for (let i = 0; i < 5; i++) {
    const placeholders = Array.from({ length: i + 1 }, (_, k) => `%${k + 1}`).join('.');
    levels1.set(i, {
      ilvl: i,
      start: 1,
      numFmt: NUM_FMTS[i]!,
      lvlText: `${placeholders}.`,
      isLgl: false,
      suff: 'tab',
      pPr: {},
      rPr: {},
    });
  }

  const levels2 = new Map<number, {
    readonly ilvl: number;
    readonly start: number;
    readonly numFmt: string;
    readonly lvlText: string;
    readonly isLgl: boolean;
    readonly suff: 'tab';
    readonly pPr: Record<string, never>;
    readonly rPr: Record<string, never>;
  }>();
  for (let i = 0; i < 5; i++) {
    levels2.set(i, {
      ilvl: i,
      start: 1,
      numFmt: 'bullet',
      lvlText: '\uF0B7',
      isLgl: false,
      suff: 'tab',
      pPr: {},
      rPr: {},
    });
  }

  return {
    abstractNums: new Map([
      ['abs1', { id: 'abs1', levels: levels1 }],
      ['abs2', { id: 'abs2', levels: levels2 }],
    ]),
    nums: new Map([
      ['1', { numId: '1', abstractNumId: 'abs1', startOverrides: new Map(), levelOverrides: new Map() }],
      ['2', { numId: '2', abstractNumId: 'abs2', startOverrides: new Map(), levelOverrides: new Map() }],
    ]),
  };
}

const arbStep: fc.Arbitrary<NumberingStep> = fc.record({
  numId: fc.constantFrom('1', '2'),
  level: fc.integer({ min: 0, max: 4 }),
});

const arbStepSequence = fc.array(arbStep, { minLength: 1, maxLength: 30 });

oracleProperty({
  id: 'numbering.counter-sequence',
  work: { ratio: 1 },
  owns: [
    'packages/core/src/formats/docx/numbering.ts#NumberingState.next',
    'packages/core/src/formats/docx/numbering.ts#NumberingState.levelFor',
  ],
  law: {
    statement:
      'NumberingState increments the active level counter on each paragraph, resets all deeper levels (> ilvl) when a shallower level increments, and emits bullet markers as unordered.',
    authority: 'ECMA-376 §17.9 & core/src/formats/docx/numbering.ts#NumberingState',
    limits: 'Tests 5-level ordered and bullet lists with default lvlRestart and start=1.',
  },
  histories: {
    arbitrary: arbStepSequence,
    runs: 80,
    fixedSeeds: [101, 202],
  },
  model(steps) {
    const counters: Record<'1' | '2', number[]> = {
      '1': new Array<number>(9).fill(0),
      '2': new Array<number>(9).fill(0),
    };
    return steps.map((step) => {
      const arr = counters[step.numId];
      arr[step.level] = (arr[step.level] ?? 0) === 0 ? 1 : (arr[step.level] ?? 0) + 1;
      for (let j = step.level + 1; j < 9; j++) {
        arr[j] = 0;
      }
      if (step.numId === '2') {
        return {
          level: step.level,
          ordered: false,
          markerText: '\u2022',
        };
      }
      const parts: string[] = [];
      for (let k = 0; k <= step.level; k++) {
        const val = arr[k] === 0 ? 1 : arr[k]!;
        parts.push(formatNumber(val, NUM_FMTS[k]!));
      }
      return {
        level: step.level,
        ordered: true,
        markerText: `${parts.join('.')}.`,
      };
    });
  },
  driver(steps, observe) {
    const state = new NumberingState(makeTestDefinitions());
    const results = steps.map((step) => {
      const marker = state.next(step.numId, step.level);
      return marker
        ? {
            level: marker.meta.level,
            ordered: marker.meta.ordered,
            markerText: marker.meta.markerText,
          }
        : undefined;
    });
    observe('markers', results);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return differs('markers', 'counter increment and deeper-level reset', byCp.get('markers'), expected) ?? pass;
  },
});

interface FormatHistory {
  readonly n: number;
  readonly numFmt: 'decimal' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman' | 'hebrew2' | 'arabicAbjad' | 'arabicAlpha' | 'aiueo' | 'iroha' | 'ideographTraditional' | 'ideographZodiac' | 'ganada' | 'chosung';
}

const arbFormatHistory: fc.Arbitrary<FormatHistory> = fc.record({
  n: fc.integer({ min: 1, max: 3999 }),
  numFmt: fc.constantFrom('decimal', 'lowerLetter', 'upperLetter', 'lowerRoman', 'upperRoman', 'hebrew2', 'arabicAbjad', 'arabicAlpha', 'aiueo', 'iroha', 'ideographTraditional', 'ideographZodiac', 'ganada', 'chosung'),
});

function parseRoman(s: string): number {
  const vals: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  const upper = s.toUpperCase();
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const cur = vals[upper[i]!] ?? 0;
    const next = vals[upper[i + 1] ?? ''] ?? 0;
    if (cur < next) total -= cur;
    else total += cur;
  }
  return total;
}

oracleProperty({
  id: 'numbering.format-validity',
  owns: [
    'packages/core/src/formats/docx/numbering.ts#formatNumber',
    'packages/core/src/formats/docx/numbering.ts#toRoman',
    'packages/core/src/formats/docx/numbering.ts#toLetters',
  ],
  law: {
    statement:
      'formatNumber produces valid non-empty representations for decimal, lowerLetter, upperLetter, lowerRoman, upperRoman and the repeating international alphabets (hebrew2, arabicAbjad, arabicAlpha, aiueo, iroha, ideographTraditional, ideographZodiac, ganada, chosung) for 1..3999 that decode back to n.',
    authority: 'ECMA-376 §17.18.59 (ST_NumberFormat) & core/src/formats/docx/numbering.ts#formatNumber',
    limits: 'Roman numerals are bounded to 1..3999.',
  },
  histories: {
    arbitrary: arbFormatHistory,
    runs: 150,
    fixedSeeds: [33, 77],
  },
  model(plan) {
    return plan;
  },
  driver(plan, observe) {
    observe('formatted', formatNumber(plan.n, plan.numFmt));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const out = observations.find((o) => o.checkpoint === 'formatted')?.value;
    if (typeof out !== 'string' || out.length === 0) {
      return violation('formatted', `Expected non-empty string, got ${JSON.stringify(out)}`, 'non-empty format');
    }

    switch (plan.numFmt) {
      case 'decimal':
        if (!/^[1-9]\d*$/.test(out) || Number(out) !== plan.n) {
          return violation('formatted', `Invalid decimal ${out} for ${plan.n}`, 'decimal validity');
        }
        break;
      case 'lowerLetter':
      case 'upperLetter': {
        const expectedLen = Math.floor((plan.n - 1) / 26) + 1;
        const expectedChar = String.fromCharCode(
          (plan.numFmt === 'upperLetter' ? 65 : 97) + ((plan.n - 1) % 26),
        );
        const expectedStr = expectedChar.repeat(expectedLen);
        if (out !== expectedStr) {
          return violation('formatted', `Expected ${expectedStr} for ${plan.n}, got ${out}`, `${plan.numFmt} validity`);
        }
        break;
      }
      case 'lowerRoman':
        if (!/^[mdclxvi]+$/.test(out) || parseRoman(out) !== plan.n) {
          return violation('formatted', `Invalid lowerRoman ${out} for ${plan.n}`, 'lowerRoman validity');
        }
        break;
      case 'upperRoman':
        if (!/^[MDCLXVI]+$/.test(out) || parseRoman(out) !== plan.n) {
          return violation('formatted', `Invalid upperRoman ${out} for ${plan.n}`, 'upperRoman validity');
        }
        break;
      default: {
        // Repeating alphabets: one glyph repeated k times decodes to (k - 1) * |alphabet| + position of the glyph.
        const alphabet = [...(INTL_ALPHABETS[plan.numFmt] as string)];
        const glyphs = [...out];
        const first = glyphs[0] as string;
        const position = alphabet.indexOf(first);
        if (position < 0 || glyphs.some((g) => g !== first) || (glyphs.length - 1) * alphabet.length + position + 1 !== plan.n) {
          return violation('formatted', `Invalid ${plan.numFmt} ${out} for ${plan.n}`, `${plan.numFmt} validity`);
        }
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// formatNumber: every format and its out-of-range fallbacks
// ---------------------------------------------------------------------------

const ALL_FMTS = [
  'decimal',
  'decimalZero',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'ordinal',
  'none',
  'chicago',
  'lowerGreek',
  'greekLowerLetter',
  'notAFormat',
  'bullet',
  'hebrew1',
  'hebrew2',
  'arabicAbjad',
  'arabicAlpha',
  'aiueo',
  'aiueoFullWidth',
  'iroha',
  'irohaFullWidth',
  'japaneseCounting',
  'chineseCounting',
  'chineseCountingThousand',
  'ideographDigital',
  'ideographTraditional',
  'ideographZodiac',
  'ganada',
  'chosung',
] as const;

type IntlFmt = Exclude<(typeof ALL_FMTS)[number], 'decimal' | 'decimalZero' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman' | 'ordinal' | 'none' | 'chicago' | 'lowerGreek' | 'greekLowerLetter' | 'notAFormat' | 'bullet'>;
const INTL_FMTS = ALL_FMTS.slice(13) as readonly IntlFmt[];

/** ECMA-376 §17.18.59 alphabets for the repeating international formats (written out independently of the implementation). */
const INTL_ALPHABETS: Readonly<Record<string, string>> = {
  hebrew2: 'אבגדהוזחטיכלמנסעפצקרשת',
  arabicAbjad: 'أبجدهوزحطيكلمنسعفصقرشتثخذضظغ',
  arabicAlpha: 'أبتثجحخدذرزسشصضطظعغفقكلمنهوي',
  aiueo: 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン',
  aiueoFullWidth: 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン',
  iroha: 'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス',
  irohaFullWidth: 'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス',
  ideographTraditional: '甲乙丙丁戊己庚辛壬癸',
  ideographZodiac: '子丑寅卯辰巳午未申酉戌亥',
  ganada: '가나다라마바사아자차카타파하',
  chosung: 'ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ',
};

const CJK_COUNTING_FMTS: readonly string[] = ['japaneseCounting', 'chineseCounting', 'chineseCountingThousand', 'ideographDigital'];

/** Hebrew numerals by table lookup: hundreds + tens + units, with 15/16 written טו/טז. */
function referenceHebrew(n: number): string {
  if (n <= 0 || n > 999) return String(n);
  const hundreds = ['', 'ק', 'ר', 'ש', 'ת', 'תק', 'תר', 'תש', 'תת', 'תתק'];
  const tens = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
  const units = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const tail = rest === 15 ? 'טו' : rest === 16 ? 'טז' : tens[Math.floor(rest / 10)]! + units[rest % 10]!;
  return hundreds[h]! + tail;
}

/** CJK numerals by recursive decomposition: 十/百/千, a leading 一 dropped, a zero gap written 零. */
function referenceCjk(n: number): string {
  if (n <= 0 || n > 9999) return String(n);
  const d = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const below100 = (v: number, dropLeadingOne: boolean): string =>
    v < 10 ? d[v]! : (dropLeadingOne && v < 20 ? '' : d[Math.floor(v / 10)]!) + '十' + d[v % 10]!;
  const place = (v: number, unit: string, divisor: number, rest: (r: number) => string, dropOne: boolean): string => {
    const lead = Math.floor(v / divisor);
    const r = v % divisor;
    const head = (dropOne && lead === 1 ? '' : d[lead]!) + unit;
    if (r === 0) return head;
    return head + (r < divisor / 10 ? '零' : '') + rest(r);
  };
  const hundreds = (v: number, dropOne: boolean): string =>
    v < 100 ? below100(v, dropOne) : place(v, '百', 100, (r) => below100(r, false), dropOne);
  return n < 1000 ? hundreds(n, true) : place(n, '千', 1000, (r) => hundreds(r, false), true);
}

interface FallbackPlan {
  readonly n: number;
  readonly numFmt: (typeof ALL_FMTS)[number];
}

const arbFallbackPlan: fc.Arbitrary<FallbackPlan> = fc.oneof(
  fc.record({
    n: fc.oneof(fc.integer({ min: -3, max: 30 }), fc.integer({ min: 3990, max: 4005 }), fc.integer({ min: 31, max: 3989 })),
    numFmt: fc.constantFrom(...ALL_FMTS),
  }),
  // Boundary values against every format: zero/negative, single digits, 10–13, and the 24/26-letter wraps.
  fc.record({
    n: fc.constantFrom(0, -1, 1, 4, 9, 10, 11, 12, 13, 24, 25, 26, 27, 48, 49, 52, 111, 3999, 4000),
    numFmt: fc.constantFrom(...ALL_FMTS),
  }),
  // International formats: every alphabet's wrap points, the Hebrew and CJK numeral boundaries, and out-of-range values.
  fc.record({
    n: fc.oneof(
      fc.integer({ min: -2, max: 130 }),
      fc.constantFrom(199, 200, 222, 399, 400, 401, 499, 500, 555, 599, 600, 700, 800, 900, 999, 1000, 1001, 1010, 1100, 2000, 5050, 9000, 9999, 10000, 10001),
    ),
    numFmt: fc.constantFrom(...INTL_FMTS),
  }),
  // decimalZero: the zero-pad edge at 0, 9, 10 and below zero.
  fc.record({
    n: fc.constantFrom(-10, -1, 0, 1, 9, 10, 11),
    numFmt: fc.constant<(typeof ALL_FMTS)[number]>('decimalZero'),
  }),
  // Ordinal suffixes: every 1/2/3 ending and the 11–13 exceptions (also at 111–113).
  fc.record({
    n: fc.constantFrom(1, 2, 3, 4, 11, 12, 13, 14, 21, 22, 23, 101, 111, 112, 113),
    numFmt: fc.constant<(typeof ALL_FMTS)[number]>('ordinal'),
  }),
);

function referenceRoman(n: number): string {
  const table: ReadonlyArray<readonly [number, string]> = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let rest = n;
  let out = '';
  for (const [v, g] of table) {
    while (rest >= v) {
      out += g;
      rest -= v;
    }
  }
  return out;
}

function referenceOrdinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

oracleProperty({
  id: 'numbering.format-fallbacks',
  owns: [
    'packages/core/src/formats/docx/numbering.ts#ordinal',
    'packages/core/src/formats/docx/numbering.ts#toCycle',
    'packages/core/src/formats/docx/numbering.ts#toHebrewNumeral',
    'packages/core/src/formats/docx/numbering.ts#toCjkNumeral',
  ],
  law: {
    statement:
      'formatNumber renders decimalZero with a leading zero below 10, ordinals with st/nd/rd/th (11–13 are th), "none" as the empty string, chicago as *†‡§ (doubled, tripled…), lowerGreek as α–ω (repeated), hebrew1 as Hebrew gematria for 1..999 (15 = טו, 16 = טז), the alphabetic international formats (hebrew2, arabicAbjad, arabicAlpha, aiueo, iroha and their full-width forms, ideographTraditional, ideographZodiac, ganada, chosung) as their alphabet repeated like letters, the CJK counting formats as 十/百/千 numerals for 1..9999, and falls back to the plain decimal string for unknown formats, roman numerals outside 1..3999, hebrew1 above 999, CJK counting above 9999 and every lettered format at n <= 0.',
    authority: 'ECMA-376 §17.18.59 (ST_NumberFormat) & core/src/formats/docx/numbering.ts#formatNumber',
    limits: 'Negative numbers are only exercised for the roman/letter/international fallbacks and decimal.',
  },
  histories: { arbitrary: arbFallbackPlan, runs: 300, fixedSeeds: [8, 9] },
  model(plan) {
    const { n, numFmt } = plan;
    switch (numFmt) {
      case 'decimalZero':
        return n >= 0 && n < 10 ? `0${n}` : String(n);
      case 'lowerLetter':
      case 'upperLetter': {
        if (n <= 0) return String(n);
        const ch = String.fromCharCode((numFmt === 'upperLetter' ? 65 : 97) + ((n - 1) % 26));
        return ch.repeat(Math.floor((n - 1) / 26) + 1);
      }
      case 'lowerRoman':
        return n <= 0 || n >= 4000 ? String(n) : referenceRoman(n);
      case 'upperRoman':
        return n <= 0 || n >= 4000 ? String(n) : referenceRoman(n).toUpperCase();
      case 'ordinal':
        return referenceOrdinal(n);
      case 'chicago': {
        if (n <= 0) return String(n);
        return ['*', '\u2020', '\u2021', '\u00A7'][(n - 1) % 4]!.repeat(Math.floor((n - 1) / 4) + 1);
      }
      case 'lowerGreek':
      case 'greekLowerLetter': {
        if (n <= 0) return String(n);
        return [...'αβγδεζηθικλμνξοπρστυφχψω'][(n - 1) % 24]!.repeat(Math.floor((n - 1) / 24) + 1);
      }
      case 'none':
        return '';
      case 'hebrew1':
        return referenceHebrew(n);
      case 'japaneseCounting':
      case 'chineseCounting':
      case 'chineseCountingThousand':
      case 'ideographDigital':
        return referenceCjk(n);
      case 'hebrew2':
      case 'arabicAbjad':
      case 'arabicAlpha':
      case 'aiueo':
      case 'aiueoFullWidth':
      case 'iroha':
      case 'irohaFullWidth':
      case 'ideographTraditional':
      case 'ideographZodiac':
      case 'ganada':
      case 'chosung': {
        if (n <= 0) return String(n);
        const glyphs = [...INTL_ALPHABETS[numFmt]!];
        return glyphs[(n - 1) % glyphs.length]!.repeat(Math.floor((n - 1) / glyphs.length) + 1);
      }
      default:
        return String(n);
    }
  },
  driver(plan, observe) {
    try {
      observe('formatted', formatNumber(plan.n, plan.numFmt));
    } catch {
      observe('formatted', '<threw>');
    }
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const out = observations.find((o) => o.checkpoint === 'formatted')?.value;
    return differs('formatted', 'format with fallbacks', out, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// formatNumber: international formats, named boundary cases
// ---------------------------------------------------------------------------

interface IntlCase {
  readonly numFmt: string;
  readonly n: number;
  readonly expected: string;
}

const intl = (numFmt: string, rows: ReadonlyArray<readonly [number, string]>): IntlCase[] => rows.map(([n, expected]) => ({ numFmt, n, expected }));

const CJK_ROWS: ReadonlyArray<readonly [number, string]> = [
  [1, '一'], [9, '九'], [10, '十'], [11, '十一'], [19, '十九'], [20, '二十'], [21, '二十一'], [90, '九十'], [99, '九十九'],
  [100, '百'], [101, '百零一'], [109, '百零九'], [110, '百一十'], [111, '百一十一'], [119, '百一十九'], [120, '百二十'], [199, '百九十九'],
  [200, '二百'], [900, '九百'], [999, '九百九十九'],
  [1000, '千'], [1001, '千零一'], [1009, '千零九'], [1010, '千零一十'], [1011, '千零一十一'], [1099, '千零九十九'], [1100, '千一百'], [1101, '千一百零一'], [1999, '千九百九十九'],
  [2000, '二千'], [2001, '二千零一'], [2024, '二千零二十四'], [9000, '九千'], [9999, '九千九百九十九'],
  [10000, '10000'], [10001, '10001'], [0, '0'], [-1, '-1'],
];

const INTL_CASES: readonly IntlCase[] = [
  ...intl('hebrew1', [
    [1, 'א'], [9, 'ט'], [10, 'י'], [11, 'יא'], [14, 'יד'], [15, 'טו'], [16, 'טז'], [17, 'יז'], [25, 'כה'], [90, 'צ'], [99, 'צט'],
    [100, 'ק'], [101, 'קא'], [115, 'קטו'], [116, 'קטז'], [200, 'ר'], [215, 'רטו'], [300, 'ש'], [316, 'שטז'], [399, 'שצט'],
    [400, 'ת'], [401, 'תא'], [415, 'תטו'], [499, 'תצט'], [500, 'תק'], [516, 'תקטז'], [600, 'תר'], [700, 'תש'], [800, 'תת'], [815, 'תתטו'], [899, 'תתצט'], [900, 'תתק'], [999, 'תתקצט'],
    [1000, '1000'], [1015, '1015'], [0, '0'], [-1, '-1'],
  ]),
  ...CJK_ROWS.flatMap(([n, expected]) => ['japaneseCounting', 'chineseCounting', 'chineseCountingThousand', 'ideographDigital'].map((numFmt) => ({ numFmt, n, expected }))),
  ...intl('hebrew2', [[1, 'א'], [22, 'ת'], [23, 'אא'], [44, 'תת'], [45, 'אאא'], [0, '0'], [-1, '-1']]),
  ...intl('arabicAbjad', [[1, 'أ'], [28, 'غ'], [29, 'أأ'], [56, 'غغ'], [57, 'أأأ'], [0, '0']]),
  ...intl('arabicAlpha', [[1, 'أ'], [28, 'ي'], [29, 'أأ'], [56, 'يي'], [-4, '-4']]),
  ...intl('aiueo', [[1, 'ア'], [46, 'ン'], [47, 'アア'], [92, 'ンン'], [93, 'アアア'], [0, '0']]),
  ...intl('aiueoFullWidth', [[1, 'ア'], [46, 'ン'], [47, 'アア']]),
  ...intl('iroha', [[1, 'イ'], [47, 'ス'], [48, 'イイ'], [94, 'スス'], [95, 'イイイ'], [0, '0']]),
  ...intl('irohaFullWidth', [[1, 'イ'], [47, 'ス'], [48, 'イイ']]),
  ...intl('ideographTraditional', [[1, '甲'], [10, '癸'], [11, '甲甲'], [20, '癸癸'], [21, '甲甲甲'], [0, '0']]),
  ...intl('ideographZodiac', [[1, '子'], [12, '亥'], [13, '子子'], [24, '亥亥'], [25, '子子子'], [-2, '-2']]),
  ...intl('ganada', [[1, '가'], [14, '하'], [15, '가가'], [28, '하하'], [29, '가가가'], [0, '0']]),
  ...intl('chosung', [[1, 'ㄱ'], [14, 'ㅎ'], [15, 'ㄱㄱ'], [28, 'ㅎㅎ'], [29, 'ㄱㄱㄱ'], [0, '0']]),
];

oracleProperty({
  id: 'numbering.format-international-cases',
  owns: [
    'packages/core/src/formats/docx/numbering.ts#formatNumber',
    'packages/core/src/formats/docx/numbering.ts#toCycle',
    'packages/core/src/formats/docx/numbering.ts#toHebrewNumeral',
    'packages/core/src/formats/docx/numbering.ts#toCjkNumeral',
  ],
  law: {
    statement:
      'formatNumber renders the ECMA-376 §17.18.59 international formats exactly: hebrew1 is gematria for 1..999 (טו/טז for 15/16, ת repeated from 500) and the plain decimal outside it; japaneseCounting, chineseCounting, chineseCountingThousand and ideographDigital are 十/百/千 numerals for 1..9999 (a leading 一 dropped, zero gaps written 零) and decimal outside it; every other international format repeats its alphabet (hebrew2 22 letters, arabicAbjad and arabicAlpha 28, aiueo 46 kana, iroha 47 kana, stems 10, branches 12, ganada 14, chosung 14), doubling after the last letter, and is decimal at n <= 0.',
    authority: 'ECMA-376 Part 1 §17.18.59 (ST_NumberFormat); core/src/formats/docx/numbering.ts#formatNumber',
    limits: 'Hand-written expectations at every alphabet wrap, Hebrew hundreds/15/16 boundary and CJK place boundary; breadth is the job of numbering.format-fallbacks.',
  },
  histories: INTL_CASES,
  work: { ratio: 1 },
  model(plan: IntlCase) {
    return plan.expected;
  },
  driver(plan: IntlCase, observe) {
    try {
      observe('formatted', formatNumber(plan.n, plan.numFmt));
    } catch {
      observe('formatted', '<threw>');
    }
  },
  check(_plan: IntlCase, observations: ReadonlyArray<Observation>, expected): Verdict {
    const out = observations.find((o) => o.checkpoint === 'formatted')?.value;
    return differs('formatted', 'international format', out, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// numbering.xml → definitions → counters, end to end
// ---------------------------------------------------------------------------

type LevelFmt = 'decimal' | 'lowerLetter' | 'upperRoman' | 'bullet' | 'none';
type Suff = 'tab' | 'space' | 'nothing' | undefined;

interface LevelCfg {
  readonly fmt: LevelFmt;
  readonly start: number;
  /** `w:lvlRestart`: undefined = element absent. */
  readonly restart: number | undefined;
  readonly isLgl: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly dstrike: boolean;
  readonly caps: boolean;
  readonly smallCaps: boolean;
  readonly color: 'FF0000' | undefined;
  /** Raw bullet glyph and its expected portable form. */
  readonly bullet: readonly [string, string];
  readonly suff: Suff;
  /** `w:ind/@w:left` in twips, undefined = no level pPr. */
  readonly leftTw: 360 | 720 | undefined;
  /** Adds a `%7` placeholder that refers to a level the abstractNum does not define. */
  readonly danglingRef: boolean;
}

interface StateCfg {
  readonly levels: readonly LevelCfg[];
  /** `w:startOverride` on num 3 at `ilvl`. */
  readonly override: { readonly ilvl: number; readonly value: number };
  /** `w:lvlOverride/w:lvl` on num 4 at `override.ilvl`. */
  readonly replacement: LevelCfg;
}

type NumId = '1' | '2' | '3' | '4' | '5' | '9';

interface StateStep {
  readonly numId: NumId;
  /** Includes out-of-range levels: -1 clamps to 0, 5 is undefined, 11 clamps to 8 (undefined). */
  readonly level: number;
}

interface StatePlan {
  readonly cfg: StateCfg;
  readonly steps: readonly StateStep[];
}

const BULLETS: ReadonlyArray<readonly [string, string]> = [
  ['', '•'],
  ['', '▪'],
  ['o', '◦'],
  ['·', '•'],
  ['', '•'],
  ['-', '-'],
  ['', '•'],
];

const arbLevelCfg: fc.Arbitrary<LevelCfg> = fc.record({
  fmt: fc.constantFrom<LevelFmt>('decimal', 'lowerLetter', 'upperRoman', 'bullet', 'none'),
  start: fc.integer({ min: 0, max: 5 }),
  restart: fc.constantFrom<number | undefined>(undefined, 0, 0, 1, 2, 3),
  isLgl: fc.boolean(),
  bold: fc.boolean(),
  italic: fc.boolean(),
  strike: fc.boolean(),
  dstrike: fc.boolean(),
  caps: fc.boolean(),
  smallCaps: fc.boolean(),
  color: fc.constantFrom<'FF0000' | undefined>(undefined, 'FF0000'),
  bullet: fc.constantFrom(...BULLETS),
  suff: fc.constantFrom<Suff>(undefined, 'tab', 'space', 'nothing'),
  leftTw: fc.constantFrom<360 | 720 | undefined>(undefined, 360, 720),
  danglingRef: fc.boolean(),
});

const arbStatePlan: fc.Arbitrary<StatePlan> = fc.record({
  cfg: fc.record({
    levels: fc.array(arbLevelCfg, { minLength: 5, maxLength: 5 }),
    override: fc.record({ ilvl: fc.integer({ min: 0, max: 4 }), value: fc.integer({ min: 0, max: 9 }) }),
    replacement: arbLevelCfg,
  }),
  steps: fc.array(
    fc.record({
      numId: fc.constantFrom<NumId>('1', '2', '3', '4', '5', '9'),
      level: fc.constantFrom(-1, 0, 1, 2, 3, 4, 5, 11),
    }),
    { minLength: 1, maxLength: 40 },
  ),
});

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function levelText(cfg: LevelCfg, i: number): string {
  if (cfg.fmt === 'bullet') return cfg.bullet[0];
  const chain = Array.from({ length: i + 1 }, (_, k) => `%${k + 1}`).join('.');
  return cfg.danglingRef ? `${chain}/%7` : chain;
}

function lvlXml(l: LevelCfg, i: number): string {
  const flags =
    (l.bold ? '<w:b/>' : '') +
    (l.italic ? '<w:i/>' : '') +
    (l.strike ? '<w:strike/>' : '') +
    (l.dstrike ? '<w:dstrike/>' : '') +
    (l.caps ? '<w:caps/>' : '') +
    (l.smallCaps ? '<w:smallCaps/>' : '') +
    (l.color !== undefined ? `<w:color w:val="${l.color}"/>` : '');
  return (
    `<w:lvl w:ilvl="${i}"><w:start w:val="${l.start}"/><w:numFmt w:val="${l.fmt}"/>` +
    (l.restart !== undefined ? `<w:lvlRestart w:val="${l.restart}"/>` : '') +
    (l.suff !== undefined ? `<w:suff w:val="${l.suff}"/>` : '') +
    (l.isLgl ? '<w:isLgl/>' : '') +
    `<w:lvlText w:val="${levelText(l, i)}"/>` +
    (l.leftTw !== undefined ? `<w:pPr><w:ind w:left="${l.leftTw}"/></w:pPr>` : '') +
    (flags !== '' ? `<w:rPr>${flags}</w:rPr>` : '') +
    '</w:lvl>'
  );
}

function numberingXml(cfg: StateCfg): string {
  const lvls = cfg.levels.map((l, i) => lvlXml(l, i)).join('');
  return (
    `<w:numbering xmlns:w="${W_NS}"><w:abstractNum w:abstractNumId="A">${lvls}</w:abstractNum>` +
    '<w:num w:numId="1"><w:abstractNumId w:val="A"/></w:num>' +
    '<w:num w:numId="2"><w:abstractNumId w:val="A"/></w:num>' +
    `<w:num w:numId="3"><w:abstractNumId w:val="A"/><w:lvlOverride w:ilvl="${cfg.override.ilvl}"><w:startOverride w:val="${cfg.override.value}"/></w:lvlOverride></w:num>` +
    `<w:num w:numId="4"><w:abstractNumId w:val="A"/><w:lvlOverride w:ilvl="${cfg.override.ilvl}">${lvlXml(cfg.replacement, cfg.override.ilvl)}</w:lvlOverride></w:num>` +
    // num 5 points at an abstractNum that does not exist; only its level override defines anything.
    `<w:num w:numId="5"><w:abstractNumId w:val="Z"/><w:lvlOverride w:ilvl="0">${lvlXml(cfg.replacement, 0)}</w:lvlOverride></w:num>` +
    '</w:numbering>'
  );
}

interface MarkerView {
  readonly threw?: true;
  readonly listId: string;
  readonly level: number;
  readonly ordered: boolean;
  readonly markerText: string;
  readonly start: number | undefined;
  readonly hasStyle: boolean;
  readonly bold: boolean | undefined;
  readonly italic: boolean | undefined;
  readonly strikethrough: string | undefined;
  readonly textTransform: string | undefined;
  readonly color: string | undefined;
  readonly suff: string;
  readonly indentLeftPt: number | undefined;
  readonly rPrBold: string | undefined;
}

function expectedStyle(l: LevelCfg): Pick<MarkerView, 'hasStyle' | 'bold' | 'italic' | 'strikethrough' | 'textTransform' | 'color'> {
  const strikethrough = l.dstrike ? 'double' : l.strike ? 'single' : undefined;
  const textTransform = l.caps ? 'uppercase' : l.smallCaps ? 'small-caps' : undefined;
  const color = l.color === undefined ? undefined : `#${l.color.toLowerCase()}`;
  return {
    hasStyle: l.bold || l.italic || strikethrough !== undefined || textTransform !== undefined || color !== undefined,
    bold: l.bold ? true : undefined,
    italic: l.italic ? true : undefined,
    strikethrough,
    textTransform,
    color,
  };
}

oracleProperty({
  id: 'numbering.xml-state-semantics',
  work: { ratio: 1 },
  owns: [
    'packages/core/src/formats/docx/numbering.ts#parseNumbering',
    'packages/core/src/formats/docx/numbering.ts#parseLevel',
    'packages/core/src/formats/docx/numbering.ts#markerRunStyle',
    'packages/core/src/formats/docx/numbering.ts#EMPTY_NUMBERING',
  ],
  law: {
    statement:
      'Definitions parsed from numbering.xml drive NumberingState so that: instances of one abstractNum share a counter sequence unless they carry a startOverride or a replacement level (then they count independently); start=0 / startOverride=0 counts 0, 1, 2... without repeating; deeper levels restart per lvlRestart (absent = after any shallower level, 0 = never, n = after level n-1 or shallower); isLgl forces decimal for other levels; placeholders for undefined levels render as 1; bullets are unordered and normalized; the marker carries the level rPr as markerStyle (absent when it formats nothing) and the level suff / indentation; ordered markers report their counter as start; unknown numIds and undefined levels yield no marker and out-of-range levels clamp to 0..8.',
    authority: 'ECMA-376 §17.9.3–§17.9.12 (lvl, lvlRestart, isLgl, startOverride, lvlOverride) & core/src/formats/docx/numbering.ts',
    limits: 'One abstractNum with five levels; level text is the dotted placeholder chain (bullets use their glyph); marker run properties limited to b/i/strike/dstrike/caps/smallCaps/color; indentation limited to w:ind/@w:left.',
  },
  histories: {
    arbitrary: arbStatePlan,
    runs: 150,
    fixedSeeds: [303, 404],
  },
  model(plan): ReadonlyArray<MarkerView | undefined> {
    const { cfg, steps } = plan;
    const counters = new Map<string, Array<number | undefined>>();
    const levelsOf = (numId: NumId): readonly (LevelCfg | undefined)[] =>
      numId === '5'
        ? [cfg.replacement, undefined, undefined, undefined, undefined]
        : numId === '4'
          ? cfg.levels.map((l, i) => (i === cfg.override.ilvl ? cfg.replacement : l))
          : cfg.levels;
    const startOf = (numId: NumId, i: number): number => {
      const lvl = levelsOf(numId)[i];
      return numId === '3' && cfg.override.ilvl === i ? cfg.override.value : (lvl as LevelCfg).start;
    };
    return steps.map((step): MarkerView | undefined => {
      if (step.numId === '9') return undefined;
      const levels = levelsOf(step.numId);
      const ilvl = Math.max(0, Math.min(8, step.level));
      const level = levels[ilvl];
      if (level === undefined) return undefined;
      const key = step.numId === '3' || step.numId === '4' || step.numId === '5' ? `num:${step.numId}` : 'abs:A';
      let c = counters.get(key);
      if (c === undefined) {
        c = new Array<number | undefined>(9).fill(undefined);
        counters.set(key, c);
      }
      c[ilvl] = c[ilvl] === undefined ? startOf(step.numId, ilvl) : (c[ilvl] as number) + 1;
      for (let j = ilvl + 1; j < 9; j++) {
        const r = levels[j]?.restart;
        if (r === 0) continue;
        const threshold = r === undefined ? j - 1 : r - 1;
        if (ilvl <= threshold) c[j] = undefined;
      }
      const ordered = level.fmt !== 'bullet' && level.fmt !== 'none';
      let markerText: string;
      if (level.fmt === 'bullet') {
        markerText = level.bullet[1];
      } else {
        markerText = levelText(level, ilvl).replace(/%([1-9])/g, (_m, d: string) => {
          const idx = Number(d) - 1;
          const lvl = levels[idx];
          const raw = c[idx];
          const value = raw === undefined ? (lvl ? startOf(step.numId, idx) : 1) : raw;
          const fmt = level.isLgl && idx !== ilvl ? 'decimal' : (lvl?.fmt ?? 'decimal');
          return formatNumber(value, fmt === 'bullet' ? 'decimal' : fmt);
        });
      }
      const style = expectedStyle(level);
      return {
        listId: key,
        level: ilvl,
        ordered,
        markerText,
        start: ordered ? (c[ilvl] as number) : undefined,
        ...style,
        suff: level.suff ?? 'tab',
        indentLeftPt: level.leftTw === undefined ? undefined : level.leftTw / 20,
        rPrBold: level.bold ? 'on' : undefined,
      };
    });
  },
  driver(plan, observe) {
    let state: NumberingState;
    try {
      state = new NumberingState(parseNumbering(numberingXml(plan.cfg), undefined));
    } catch {
      observe('markers', 'parse threw');
      return;
    }
    const views = plan.steps.map((step): MarkerView | undefined => {
      try {
        const marker = state.next(step.numId, step.level);
        if (marker === undefined) return undefined;
        const st = marker.meta.markerStyle;
        return {
          listId: marker.meta.listId,
          level: marker.meta.level,
          ordered: marker.meta.ordered,
          markerText: marker.meta.markerText,
          start: marker.meta.start,
          hasStyle: st !== undefined,
          bold: st?.bold,
          italic: st?.italic,
          strikethrough: st?.strikethrough,
          textTransform: st?.textTransform,
          color: st?.color,
          suff: marker.suff,
          indentLeftPt: marker.pPr.indentLeftPt,
          rPrBold: marker.rPr.bold,
        };
      } catch {
        return { threw: true } as unknown as MarkerView;
      }
    });
    observe('markers', views);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return differs('markers', 'markers derived from numbering.xml', byCp.get('markers'), expected) ?? pass;
  },
});

interface BulletPlan {
  readonly text: string;
}

const arbBulletPlan: fc.Arbitrary<BulletPlan> = fc.record({
  text: fc.oneof(
    fc.constantFrom('', 'o', '·', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '-', 'x'),
    fc.string({ maxLength: 4 }),
  ),
});

const KNOWN_BULLETS: Readonly<Record<string, string>> = {
  '': '•',
  '': '▪',
  '': '◦',
  '': '❖',
  '': '➢',
  '': '✓',
  '': '➔',
  '': '■',
  '': '❑',
  o: '◦',
  '·': '•',
};

oracleProperty({
  id: 'numbering.bullet-normalization',
  owns: ['packages/core/src/formats/docx/numbering.ts#normalizeBullet'],
  law: {
    statement:
      'normalizeBullet maps each known Symbol/Wingdings private-use bullet (and Courier "o") to its portable glyph, maps any other U+F000–U+F0FF code point to a bullet, keeps all other characters, and never returns an empty string.',
    authority: 'core/src/formats/docx/numbering.ts#normalizeBullet (Symbol/Wingdings code charts)',
    limits: 'Per-character mapping; multi-character input maps each character independently.',
  },
  histories: { arbitrary: arbBulletPlan, runs: 150, fixedSeeds: [5, 6] },
  model(plan) {
    let out = '';
    for (const ch of plan.text) {
      const known = KNOWN_BULLETS[ch];
      if (known !== undefined) out += known;
      else if (ch >= '' && ch <= '') out += '•';
      else out += ch;
    }
    return out === '' ? '•' : out;
  },
  driver(plan, observe) {
    observe('bullet', normalizeBullet(plan.text));
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const out = observations.find((o) => o.checkpoint === 'bullet')?.value;
    if (typeof out !== 'string' || out === '') return violation('bullet', 'normalizeBullet returned an empty or non-string value', 'non-empty');
    return differs('bullet', 'normalized bullet text', out, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// parseNumbering: malformed and partial numbering.xml
// ---------------------------------------------------------------------------

type LglAttr = 'absent' | 'noval' | '0' | 'false' | '1' | 'true';

interface RawLevel {
  readonly ilvl: 0 | 1 | 2 | undefined;
  readonly lgl: LglAttr;
}

interface RawAbstract {
  readonly id: 'A' | 'B' | undefined;
  readonly levels: readonly RawLevel[];
}

interface RawOverride {
  readonly ilvl: 0 | 1 | 2 | undefined;
  readonly startOverride: number | undefined;
  readonly lvl: RawLevel | undefined;
}

interface RawNum {
  readonly numId: '1' | '2' | undefined;
  readonly abstractNumId: 'A' | 'B' | undefined;
  readonly overrides: readonly RawOverride[];
}

interface MalformedPlan {
  readonly abstracts: readonly RawAbstract[];
  readonly nums: readonly RawNum[];
}

const arbRawLevel: fc.Arbitrary<RawLevel> = fc.record({
  ilvl: fc.constantFrom<0 | 1 | 2 | undefined>(0, 1, 2, undefined),
  lgl: fc.constantFrom<LglAttr>('absent', 'noval', '0', 'false', '1', 'true'),
});

const arbMalformed: fc.Arbitrary<MalformedPlan> = fc.record({
  abstracts: fc.array(
    fc.record({
      id: fc.constantFrom<'A' | 'B' | undefined>('A', 'B', undefined),
      levels: fc.array(arbRawLevel, { maxLength: 4 }),
    }),
    { maxLength: 3 },
  ),
  nums: fc.array(
    fc.record({
      numId: fc.constantFrom<'1' | '2' | undefined>('1', '2', undefined),
      abstractNumId: fc.constantFrom<'A' | 'B' | undefined>('A', 'B', undefined),
      overrides: fc.array(
        fc.record({
          ilvl: fc.constantFrom<0 | 1 | 2 | undefined>(0, 1, 2, undefined),
          startOverride: fc.constantFrom<number | undefined>(undefined, 0, 4),
          lvl: fc.option(arbRawLevel, { nil: undefined }),
        }),
        { maxLength: 3 },
      ),
    }),
    { maxLength: 4 },
  ),
});

function rawLevelXml(l: RawLevel): string {
  const lgl = l.lgl === 'absent' ? '' : l.lgl === 'noval' ? '<w:isLgl/>' : `<w:isLgl w:val="${l.lgl}"/>`;
  return `<w:lvl${l.ilvl !== undefined ? ` w:ilvl="${l.ilvl}"` : ''}>${lgl}</w:lvl>`;
}

function malformedXml(plan: MalformedPlan): string {
  const abs = plan.abstracts
    .map((a) => `<w:abstractNum${a.id !== undefined ? ` w:abstractNumId="${a.id}"` : ''}>${a.levels.map(rawLevelXml).join('')}</w:abstractNum>`)
    .join('');
  const nums = plan.nums
    .map((n) => {
      const ov = n.overrides
        .map(
          (o) =>
            `<w:lvlOverride${o.ilvl !== undefined ? ` w:ilvl="${o.ilvl}"` : ''}>` +
            (o.startOverride !== undefined ? `<w:startOverride w:val="${o.startOverride}"/>` : '') +
            (o.lvl !== undefined ? rawLevelXml(o.lvl) : '') +
            '</w:lvlOverride>',
        )
        .join('');
      return `<w:num${n.numId !== undefined ? ` w:numId="${n.numId}"` : ''}>${n.abstractNumId !== undefined ? `<w:abstractNumId w:val="${n.abstractNumId}"/>` : ''}${ov}</w:num>`;
    })
    .join('');
  return `<w:numbering xmlns:w="${W_NS}">${abs}${nums}</w:numbering>`;
}

const isLglOf = (l: RawLevel): boolean => l.lgl !== 'absent' && l.lgl !== '0' && l.lgl !== 'false';

interface DefsView {
  readonly abstractNums: ReadonlyArray<readonly [string, ReadonlyArray<readonly [number, boolean]>]>;
  readonly nums: ReadonlyArray<
    readonly [string, string, ReadonlyArray<readonly [number, number]>, ReadonlyArray<readonly [number, number, boolean]>]
  >;
}

oracleProperty({
  id: 'numbering.parse-malformed',
  law: {
    statement:
      'parseNumbering keeps only abstractNums with an id and levels with an ilvl (later duplicates win), keeps only nums with both numId and abstractNumId, records a startOverride only for overrides that name an ilvl, records a level override only when its lvl carries an ilvl, and reads isLgl as true unless absent or val is 0/false. EMPTY_NUMBERING defines nothing.',
    authority: 'ECMA-376 §17.9.1 (abstractNum), §17.9.15 (num), §17.9.8 (isLgl) & core/src/formats/docx/numbering.ts#parseNumbering',
    limits: 'Only the structural attributes (ids, ilvl, startOverride, isLgl) are varied; other level properties are covered by numbering.xml-state-semantics.',
  },
  histories: { arbitrary: arbMalformed, runs: 150, fixedSeeds: [12, 13] },
  model(plan): DefsView & { readonly empty: readonly [number, number] } {
    const abstractNums = new Map<string, Map<number, boolean>>();
    for (const a of plan.abstracts) {
      if (a.id === undefined) continue;
      const levels = new Map<number, boolean>();
      for (const l of a.levels) if (l.ilvl !== undefined) levels.set(l.ilvl, isLglOf(l));
      abstractNums.set(a.id, levels);
    }
    const nums = new Map<string, [string, Map<number, number>, Map<number, [number, boolean]>]>();
    for (const n of plan.nums) {
      if (n.numId === undefined || n.abstractNumId === undefined) continue;
      const starts = new Map<number, number>();
      const lvls = new Map<number, [number, boolean]>();
      for (const o of n.overrides) {
        if (o.ilvl === undefined) continue;
        if (o.startOverride !== undefined) starts.set(o.ilvl, o.startOverride);
        if (o.lvl !== undefined && o.lvl.ilvl !== undefined) lvls.set(o.ilvl, [o.lvl.ilvl, isLglOf(o.lvl)]);
      }
      nums.set(n.numId, [n.abstractNumId, starts, lvls]);
    }
    return {
      abstractNums: [...abstractNums].map(([id, l]) => [id, [...l]] as const),
      nums: [...nums].map(([id, [abs, st, lv]]) => [id, abs, [...st], [...lv].map(([k, [i, g]]) => [k, i, g] as const)] as const),
      empty: [0, 0],
    };
  },
  driver(plan, observe) {
    let defs: ReturnType<typeof parseNumbering>;
    try {
      defs = parseNumbering(malformedXml(plan), undefined);
    } catch {
      observe('defs', 'parse threw');
      return;
    }
    let view: DefsView & { readonly empty: readonly [number, number] };
    try {
      view = {
      abstractNums: [...defs.abstractNums].map(
        ([id, a]) => [a.id === id ? id : `${id}!=${a.id}`, [...a.levels].map(([k, l]) => [k, l.isLgl] as const)] as const,
      ),
      nums: [...defs.nums].map(
        ([id, n]) =>
          [
            id,
            n.abstractNumId,
            [...n.startOverrides],
            [...n.levelOverrides].map(([k, l]) => [k, l.ilvl, l.isLgl] as const),
          ] as const,
      ),
      empty: [EMPTY_NUMBERING.abstractNums.size, EMPTY_NUMBERING.nums.size],
      };
    } catch {
      observe('defs', 'view threw');
      return;
    }
    observe('defs', view);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return differs('defs', 'parsed numbering definitions', byCp.get('defs'), expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// §17.9.21 w:numStyleLink / §17.9.27 w:styleLink indirection
// ---------------------------------------------------------------------------

interface StyleLinkPlan {
  readonly kind: 'direct' | 'chain' | 'cycle' | 'missing' | 'own-levels';
  readonly styleName: string;
}

const arbStyleLinkPlan: fc.Arbitrary<StyleLinkPlan> = fc.record({
  kind: fc.constantFrom<'direct' | 'chain' | 'cycle' | 'missing' | 'own-levels'>('direct', 'chain', 'cycle', 'missing', 'own-levels'),
  styleName: fc.constantFrom('H2Restart', 'Defaultul', 'ThesisList'),
});

oracleProperty({
  id: 'numbering.num-style-link-indirection',
  owns: ['packages/core/src/formats/docx/numbering.ts#parseNumbering'],
  law: {
    statement:
      'An abstractNum with no levels and w:numStyleLink resolves its levels from the abstractNum declaring matching w:styleLink (transitively, with cycle termination); an abstractNum that already defines levels keeps them, and missing or cyclic links leave levels empty without looping.',
    authority: 'ECMA-376 Part 1 §17.9.21 (numStyleLink) & §17.9.27 (styleLink)',
    limits: 'Tests direct, two-hop chain, 2-cycle, dangling link, and own-levels precedence.',
  },
  histories: { arbitrary: arbStyleLinkPlan, runs: 40, fixedSeeds: [7, 19] },
  model(plan) {
    if (plan.kind === 'direct' || plan.kind === 'chain') return '1.';
    if (plan.kind === 'own-levels') return 'a)';
    return null;
  },
  driver(plan, observe) {
    const s = plan.styleName;
    let body = '';
    if (plan.kind === 'direct') {
      body = `
        <w:abstractNum w:abstractNumId="1"><w:styleLink w:val="${s}"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="${s}"/></w:abstractNum>`;
    } else if (plan.kind === 'chain') {
      body = `
        <w:abstractNum w:abstractNumId="1"><w:styleLink w:val="${s}Base"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="3"><w:styleLink w:val="${s}"/><w:numStyleLink w:val="${s}Base"/></w:abstractNum>
        <w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="${s}"/></w:abstractNum>`;
    } else if (plan.kind === 'cycle') {
      body = `
        <w:abstractNum w:abstractNumId="2"><w:styleLink w:val="${s}A"/><w:numStyleLink w:val="${s}B"/></w:abstractNum>
        <w:abstractNum w:abstractNumId="3"><w:styleLink w:val="${s}B"/><w:numStyleLink w:val="${s}A"/></w:abstractNum>`;
    } else if (plan.kind === 'missing') {
      body = `<w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="${s}Missing"/></w:abstractNum>`;
    } else {
      body = `
        <w:abstractNum w:abstractNumId="1"><w:styleLink w:val="${s}"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="${s}"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum>`;
    }
    const xml = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${body}<w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num></w:numbering>`;
    const defs = parseNumbering(xml, undefined);
    const state = new NumberingState(defs);
    const marker = state.next('2', 0);
    observe('marker', marker?.meta.markerText ?? null);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const out = observations.find((o) => o.checkpoint === 'marker')?.value;
    return differs('marker', 'numStyleLink resolved marker', out, expected) ?? pass;
  },
});
