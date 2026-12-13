import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import {
  resolveParagraphProps,
  resolveRunProps,
  resolveRunStyle,
  resolveStyleChain,
  sanitizeCssColor,
  type ParaProps,
  type RunProps,
  type StyleDef,
  type StyleSheet,
  type TableLayer,
  type Toggle,
} from '../../src/index.js';

type ToggleKey = 'bold' | 'italic' | 'strike' | 'dstrike' | 'caps' | 'smallCaps' | 'hidden';
const TOGGLE_KEYS: readonly ToggleKey[] = ['bold', 'italic', 'strike', 'dstrike', 'caps', 'smallCaps', 'hidden'];

interface StyleSpec {
  readonly id: string;
  readonly type: 'paragraph' | 'character';
  readonly basedOn?: string;
  readonly pPr: ParaProps;
  readonly rPr: RunProps;
}

interface CascadeHistory {
  readonly docDefaults: { readonly pPr: ParaProps; readonly rPr: RunProps };
  readonly styles: readonly StyleSpec[];
  readonly paragraphStyleId?: string;
  readonly characterStyleId?: string;
  readonly table?: TableLayer;
  readonly numbering?: ParaProps;
  readonly directPara?: ParaProps;
  readonly directRun?: RunProps;
}

const arbToggle: fc.Arbitrary<Toggle | undefined> = fc.constantFrom(undefined, 'on', 'off', 'inherit');
const arbColor: fc.Arbitrary<string | undefined> = fc.constantFrom(
  undefined,
  'auto',
  '000000',
  'FFFFFF',
  '112233',
  'CC0000',
  '00AA55',
);
const arbBgColor: fc.Arbitrary<string | undefined> = fc.constantFrom(undefined, '000000', '101010', 'EEEEEE', 'FFFFFF');
const arbAlignment = fc.constantFrom(undefined, 'left' as const, 'center' as const, 'right' as const, 'justify' as const);

const arbRunProps: fc.Arbitrary<RunProps> = fc.record({
  fontFamily: fc.constantFrom(undefined, 'Calibri', 'Arial', 'Georgia', 'Courier New'),
  fontSizePt: fc.constantFrom(undefined, 9, 11, 14, 18, 24),
  bold: arbToggle,
  italic: arbToggle,
  strike: arbToggle,
  dstrike: arbToggle,
  caps: arbToggle,
  smallCaps: arbToggle,
  hidden: arbToggle,
  color: arbColor,
  backgroundColor: arbBgColor,
});

const arbParaProps: fc.Arbitrary<ParaProps> = fc.record({
  alignment: arbAlignment,
  spaceBeforePt: fc.constantFrom(undefined, 0, 6, 12, 24),
  spaceAfterPt: fc.constantFrom(undefined, 0, 4, 8, 16),
  indentLeftPt: fc.constantFrom(undefined, 0, 18, 36),
  backgroundColor: arbBgColor,
  keepNext: fc.constantFrom(undefined, true, false),
});

function buildStyleSheet(
  docDefaults: { readonly pPr: ParaProps; readonly rPr: RunProps },
  specs: readonly StyleSpec[],
): StyleSheet {
  const styles = new Map<string, StyleDef>();
  for (const s of specs) {
    styles.set(s.id, {
      id: s.id,
      type: s.type,
      isDefault: false,
      pPr: s.pPr,
      rPr: s.rPr,
      ...(s.basedOn !== undefined ? { basedOn: s.basedOn } : {}),
    });
  }
  return {
    docDefaults,
    styles,
    cycleIds: new Set(),
    chainCache: new Map(),
  };
}

/** Independent, uncached brute-force chain walker (base -> derived). */
function referenceChain(specs: readonly StyleSpec[], startId: string | undefined): {
  chain: StyleSpec[];
  cycleIds: string[];
} {
  if (startId === undefined) return { chain: [], cycleIds: [] };
  const byId = new Map(specs.map((s) => [s.id, s]));
  const chain: StyleSpec[] = [];
  const seen = new Set<string>();
  const cycleIds: string[] = [];
  let cur: string | undefined = startId;
  while (cur !== undefined) {
    if (seen.has(cur)) {
      cycleIds.push(...seen);
      break;
    }
    seen.add(cur);
    const def = byId.get(cur);
    if (def === undefined) break;
    chain.unshift(def);
    cur = def.basedOn;
  }
  cycleIds.sort();
  return { chain, cycleIds };
}

function mergeDefined<T extends object>(layers: readonly (T | undefined)[]): T {
  const out: Record<string, unknown> = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out as T;
}

function isDarkHex(hex: string): boolean {
  const n = Number.parseInt(hex, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b < 110;
}

const arbCascadeHistory: fc.Arbitrary<CascadeHistory> = fc
  .tuple(
    arbParaProps,
    arbRunProps,
    fc.array(arbParaProps, { minLength: 3, maxLength: 3 }),
    fc.array(arbRunProps, { minLength: 3, maxLength: 3 }),
    fc.array(arbRunProps, { minLength: 2, maxLength: 2 }),
    fc.option(fc.constantFrom('P0', 'P1', 'P2'), { nil: undefined }),
    fc.option(fc.constantFrom('C0', 'C1'), { nil: undefined }),
    fc.option(fc.record({ pPr: arbParaProps, rPr: arbRunProps }), { nil: undefined }),
    fc.option(arbParaProps, { nil: undefined }),
    fc.option(arbParaProps, { nil: undefined }),
    fc.option(arbRunProps, { nil: undefined }),
  )
  .map(([defP, defR, pParas, pRuns, cRuns, pStyleId, cStyleId, table, numbering, directPara, directRun]) => {
    const styles: StyleSpec[] = [
      { id: 'P0', type: 'paragraph', pPr: pParas[0]!, rPr: pRuns[0]! },
      { id: 'P1', type: 'paragraph', basedOn: 'P0', pPr: pParas[1]!, rPr: pRuns[1]! },
      { id: 'P2', type: 'paragraph', basedOn: 'P1', pPr: pParas[2]!, rPr: pRuns[2]! },
      { id: 'C0', type: 'character', pPr: {}, rPr: cRuns[0]! },
      { id: 'C1', type: 'character', basedOn: 'C0', pPr: {}, rPr: cRuns[1]! },
    ];
    return {
      docDefaults: { pPr: defP, rPr: defR },
      styles,
      ...(pStyleId !== undefined ? { paragraphStyleId: pStyleId } : {}),
      ...(cStyleId !== undefined ? { characterStyleId: cStyleId } : {}),
      ...(table !== undefined ? { table } : {}),
      ...(numbering !== undefined ? { numbering } : {}),
      ...(directPara !== undefined ? { directPara } : {}),
      ...(directRun !== undefined ? { directRun } : {}),
    };
  });

oracleProperty({
  id: 'styles.precedence-and-toggles',
  law: {
    statement:
      'Style resolution follows docDefaults < table < pStyle < rStyle/numbering < direct precedence, applies OOXML XOR toggle semantics for character styles, and never emits #auto CSS colors.',
    authority: 'ECMA-376 §17.7.3 (toggle properties) & core/src/formats/docx/styles.ts',
    limits: 'Tests flat/linear style chains; border and numPr deep-merging are tested separately.',
  },
  histories: {
    arbitrary: arbCascadeHistory,
    runs: 80,
    fixedSeeds: [42, 1337],
  },
  model(plan) {
    const pChain = referenceChain(plan.styles, plan.paragraphStyleId).chain;
    const cChain = referenceChain(plan.styles, plan.characterStyleId).chain;

    const pStyleMerged = mergeDefined(pChain.map((s) => s.pPr));
    const expectedPara = mergeDefined<ParaProps>([
      plan.docDefaults.pPr,
      plan.table?.pPr,
      pStyleMerged,
      plan.numbering,
      plan.directPara,
    ]);

    const pRunLayer = mergeDefined(pChain.map((s) => s.rPr));
    const cRunLayer = mergeDefined(cChain.map((s) => s.rPr));

    const expectedToggles = {} as Record<ToggleKey, boolean>;
    for (const k of TOGGLE_KEYS) {
      let v = plan.docDefaults.rPr[k] === 'on';
      const t = plan.table?.rPr[k];
      if (t === 'on') v = true;
      else if (t === 'off') v = false;
      const p = pRunLayer[k];
      if (p === 'on') v = true;
      else if (p === 'off') v = false;
      const c = cRunLayer[k];
      if (c === 'on') v = !v;
      else if (c === 'off') v = false;
      const d = plan.directRun?.[k];
      if (d === 'on') v = true;
      else if (d === 'off') v = false;
      expectedToggles[k] = v;
    }

    const mergedRun = mergeDefined<RunProps>([
      plan.docDefaults.rPr,
      plan.table?.rPr,
      pRunLayer,
      cRunLayer,
      plan.directRun,
    ]);

    let expectedCssColor: string | undefined;
    if (mergedRun.color === 'auto' || mergedRun.color === undefined) {
      if (mergedRun.backgroundColor !== undefined && isDarkHex(mergedRun.backgroundColor)) {
        expectedCssColor = '#ffffff';
      }
    } else {
      expectedCssColor = sanitizeCssColor(mergedRun.color);
    }

    return {
      expectedPara,
      expectedToggles,
      expectedCssColor,
      expectedFontFamily: mergedRun.fontFamily,
      expectedFontSizePt: mergedRun.fontSizePt,
    };
  },
  driver(plan, observe) {
    const sheet = buildStyleSheet(plan.docDefaults, plan.styles);
    const para = resolveParagraphProps(sheet, {
      styleId: plan.paragraphStyleId,
      table: plan.table,
      numbering: plan.numbering,
      direct: plan.directPara,
    });
    const runProps = resolveRunProps(sheet, {
      paragraphStyleId: plan.paragraphStyleId,
      characterStyleId: plan.characterStyleId,
      table: plan.table,
      direct: plan.directRun,
    });
    const runStyle = resolveRunStyle(sheet, {
      paragraphStyleId: plan.paragraphStyleId,
      characterStyleId: plan.characterStyleId,
      table: plan.table,
      direct: plan.directRun,
    });

    observe('paraProps', para);
    observe('runToggles', runProps.toggles);
    observe('cssColor', runStyle.style.color);
    observe('fontFamily', runStyle.style.fontFamily);
    observe('fontSizePt', runStyle.style.fontSizePt);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    const cssColor = byCp.get('cssColor');
    if (cssColor === '#auto') {
      return {
        kind: 'violation',
        checkpoint: 'cssColor',
        law: 'auto color must never produce #auto',
        difference: 'Observed invalid #auto CSS color',
        values: { actual: cssColor, expected: expected.expectedCssColor },
      };
    }
    return (
      differs('paraProps', 'paragraph precedence', byCp.get('paraProps'), expected.expectedPara) ??
      differs('runToggles', 'OOXML toggle XOR semantics', byCp.get('runToggles'), expected.expectedToggles) ??
      differs('cssColor', 'auto/hex CSS color resolution', cssColor, expected.expectedCssColor) ??
      differs('fontFamily', 'run fontFamily precedence', byCp.get('fontFamily'), expected.expectedFontFamily) ??
      differs('fontSizePt', 'run fontSizePt precedence', byCp.get('fontSizePt'), expected.expectedFontSizePt) ??
      pass
    );
  },
});

interface CycleHistory {
  readonly edges: readonly (readonly [string, string | undefined])[];
  readonly startId: string;
}

const NODE_IDS = ['S0', 'S1', 'S2', 'S3'] as const;

const arbCycleHistory: fc.Arbitrary<CycleHistory> = fc.record({
  edges: fc.tuple(
    fc.option(fc.constantFrom(...NODE_IDS), { nil: undefined }),
    fc.option(fc.constantFrom(...NODE_IDS), { nil: undefined }),
    fc.option(fc.constantFrom(...NODE_IDS), { nil: undefined }),
    fc.option(fc.constantFrom(...NODE_IDS), { nil: undefined }),
  ).map(([e0, e1, e2, e3]) => [
    ['S0', e0],
    ['S1', e1],
    ['S2', e2],
    ['S3', e3],
  ]),
  startId: fc.constantFrom(...NODE_IDS, 'MISSING'),
});

oracleProperty({
  id: 'styles.cycle-safety',
  law: {
    statement:
      'resolveStyleChain always terminates on arbitrary w:basedOn graphs, truncates cycles without repeating styles, and records participating cycleIds.',
    authority: 'core/src/formats/docx/styles.ts#resolveStyleChain',
    limits: 'Graph size is 4 style nodes plus missing id.',
  },
  histories: {
    arbitrary: arbCycleHistory,
    runs: 80,
    fixedSeeds: [7, 99],
  },
  model(plan) {
    const specs: StyleSpec[] = plan.edges.map(([id, basedOn]) => ({
      id,
      type: 'paragraph',
      ...(basedOn !== undefined ? { basedOn } : {}),
      pPr: {},
      rPr: {},
    }));
    const { chain, cycleIds } = referenceChain(specs, plan.startId);
    return {
      chainIds: chain.map((s) => s.id),
      cycleIds,
    };
  },
  driver(plan, observe) {
    const specs: StyleSpec[] = plan.edges.map(([id, basedOn]) => ({
      id,
      type: 'paragraph',
      ...(basedOn !== undefined ? { basedOn } : {}),
      pPr: {},
      rPr: {},
    }));
    const sheet = buildStyleSheet({ pPr: {}, rPr: {} }, specs);
    const chain = resolveStyleChain(sheet, plan.startId);
    observe('chainIds', chain.map((s) => s.id));
    observe('cycleIds', [...sheet.cycleIds].sort());
  },
  check(_plan, observations, expected) {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return (
      differs('chainIds', 'cycle-truncated chain', byCp.get('chainIds'), expected.chainIds) ??
      differs('cycleIds', 'recorded cycleIds', byCp.get('cycleIds'), expected.cycleIds) ??
      pass
    );
  },
});
