import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import {
  formatNumber,
  NumberingState,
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
  readonly numFmt: 'decimal' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman';
}

const arbFormatHistory: fc.Arbitrary<FormatHistory> = fc.record({
  n: fc.integer({ min: 1, max: 3999 }),
  numFmt: fc.constantFrom('decimal', 'lowerLetter', 'upperLetter', 'lowerRoman', 'upperRoman'),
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
  law: {
    statement:
      'formatNumber produces valid non-empty representations for decimal, lowerLetter, upperLetter, lowerRoman, and upperRoman for 1..3999 that decode back to n.',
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
    }
    return pass;
  },
});
