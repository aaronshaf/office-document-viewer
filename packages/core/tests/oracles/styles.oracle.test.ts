import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import {
  mergeParaProps,
  mergeRunProps,
  resolveParagraphProps,
  resolveRunProps,
  resolveRunStyle,
  resolveStyleChain,
  sanitizeCssColor,
  type ParaProps,
  type ParaTab,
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
  owns: [
    'packages/core/src/formats/docx/styles.ts#resolveParagraphProps',
    'packages/core/src/formats/docx/styles.ts#resolveRunProps',
    'packages/core/src/formats/docx/styles.ts#mergeRunProps',
    'packages/core/src/formats/docx/styles.ts#mergeParaProps',
    'packages/core/src/formats/docx/styles.ts#resolveStyleChain',
    'packages/core/src/formats/docx/styles.ts#effectiveStyleParaProps',
    'packages/core/src/formats/docx/styles.ts#effectiveStyleRunProps',
  ],
  law: {
    statement:
      'Style resolution follows docDefaults < table < pStyle < rStyle/numbering < direct precedence, applies OOXML XOR toggle semantics for character styles, and never emits #auto CSS colors.',
    authority: 'ECMA-376 §17.7.3 (toggle properties) & core/src/formats/docx/styles.ts',
    limits: 'Tests flat/linear style chains; border and numPr deep-merging are tested separately.',
  },
  work: { ratio: 1 },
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
    try {
      driveCascade(plan, observe);
    } catch (error) {
      observe('error', describeThrow(error));
    }
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    const thrown = differs('error', 'cascade resolution never throws on well-formed style sheets', byCp.get('error'), undefined);
    if (thrown !== undefined) return thrown;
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

function describeThrow(error: unknown): string {
  return `threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
}

function driveCascade(plan: CascadeHistory, observe: (checkpoint: string, value: unknown) => void): void {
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
}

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
  owns: ['packages/core/src/formats/docx/styles.ts#resolveStyleChain'],
  law: {
    statement:
      'resolveStyleChain always terminates on arbitrary w:basedOn graphs, truncates cycles without repeating styles, and records participating cycleIds.',
    authority: 'core/src/formats/docx/styles.ts#resolveStyleChain',
    limits: 'Graph size is 4 style nodes plus missing id.',
  },
  work: { ratio: 1 },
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
    try {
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
      // The memoised second resolution is the same chain and records no further cycle ids.
      observe('chainIdsAgain', resolveStyleChain(sheet, plan.startId).map((s) => s.id));
      observe('cycleIdsAgain', [...sheet.cycleIds].sort());
    } catch (error) {
      observe('error', describeThrow(error));
    }
  },
  check(_plan, observations, expected) {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return (
      differs('error', 'resolveStyleChain never throws on arbitrary basedOn graphs', byCp.get('error'), undefined) ??
      differs('chainIds', 'cycle-truncated chain', byCp.get('chainIds'), expected.chainIds) ??
      differs('cycleIds', 'recorded cycleIds', byCp.get('cycleIds'), expected.cycleIds) ??
      differs('chainIdsAgain', 'memoised chain equals the first resolution', byCp.get('chainIdsAgain'), expected.chainIds) ??
      differs('cycleIdsAgain', 'a memoised lookup records no new cycle ids', byCp.get('cycleIdsAgain'), expected.cycleIds) ??
      pass
    );
  },
});

// ---------------------------------------------------------------------------------------------
// Property merging
// ---------------------------------------------------------------------------------------------

type EdgeSides = 'top' | 'right' | 'bottom' | 'left';

interface MergeHistory {
  readonly baseP: ParaProps;
  readonly overP: ParaProps | undefined;
  readonly baseR: RunProps;
  readonly overR: RunProps | undefined;
}

const arbEdge = fc.constantFrom(
  { style: 'single' as const, widthPt: 0.5, color: '#ff0000' },
  { style: 'double' as const, widthPt: 1.5, color: '#00ff00' },
  { style: 'none' as const, widthPt: 0 },
);

const arbBorders: fc.Arbitrary<NonNullable<ParaProps['borders']> | undefined> = fc
  .array(fc.option(arbEdge, { nil: undefined }), { minLength: 4, maxLength: 4 })
  .chain((edges) =>
    fc.constantFrom(false, true, true).map((present) => {
      if (!present) return undefined;
      const out: NonNullable<ParaProps['borders']> = {};
      (['top', 'right', 'bottom', 'left'] as const).forEach((side: EdgeSides, i) => {
        if (edges[i] !== undefined) out[side] = edges[i];
      });
      return out;
    }),
  );

const arbTab: fc.Arbitrary<ParaTab> = fc.record({
  positionPt: fc.constantFrom(0, 36, 72, 144, 216),
  alignment: fc.constantFrom('left' as const, 'center' as const, 'right' as const, 'decimal' as const, 'clear' as const),
});

const arbTabStops: fc.Arbitrary<ParaTab[] | undefined> = fc.option(fc.array(arbTab, { minLength: 0, maxLength: 4 }), { nil: undefined });

const arbNumPr: fc.Arbitrary<ParaProps['numPr']> = fc.option(
  fc.record(
    { numId: fc.constantFrom('1', '2', '0'), ilvl: fc.constantFrom(0, 1, 2) },
    { requiredKeys: [] },
  ),
  { nil: undefined },
);

const arbMergeParaProps: fc.Arbitrary<ParaProps> = fc
  .tuple(arbParaProps, arbBorders, arbTabStops, arbNumPr, fc.constantFrom(undefined, 'ltr' as const, 'rtl' as const))
  .map(([scalars, borders, tabStops, numPr, direction]) => ({
    ...scalars,
    ...(borders !== undefined ? { borders } : { borders: undefined }),
    ...(tabStops !== undefined ? { tabStops } : { tabStops: undefined }),
    ...(numPr !== undefined ? { numPr } : { numPr: undefined }),
    direction,
  }));

const arbMergeHistory: fc.Arbitrary<MergeHistory> = fc.record({
  baseP: arbMergeParaProps,
  overP: fc.option(arbMergeParaProps, { nil: undefined }),
  baseR: arbRunProps,
  overR: fc.option(arbRunProps, { nil: undefined }),
});

const isDefined = (v: unknown): boolean => v !== undefined;

/** Reference merge: defined override keys win; `borders`/`numPr` merge field-wise; `tabStops` merge by position. */
function referenceParaMerge(base: ParaProps, over: ParaProps | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) if (isDefined(v)) out[k] = v;
  if (over === undefined) return out;
  for (const [k, v] of Object.entries(over)) {
    if (!isDefined(v)) continue;
    if (k === 'borders') {
      const merged: Record<string, unknown> = {};
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const e = over.borders?.[side] ?? base.borders?.[side];
        if (e !== undefined) merged[side] = e;
      }
      out[k] = merged;
    } else if (k === 'numPr') {
      out[k] = { ...(base.numPr ?? {}), ...(over.numPr ?? {}) };
    } else if (k === 'tabStops') {
      const positions = new Map<number, ParaTab>();
      for (const t of base.tabStops ?? []) positions.set(t.positionPt, t);
      for (const t of over.tabStops ?? []) positions.set(t.positionPt, t);
      out[k] = [...positions.values()];
    } else {
      out[k] = v;
    }
  }
  return out;
}

function definedOnly(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => isDefined(v)));
}

/** Tab stops are keyed by position, so their order is not part of the contract. */
function canonical(value: Record<string, unknown> | ParaProps): Record<string, unknown> {
  const out: Record<string, unknown> = definedOnly(value);
  if (Array.isArray(out.tabStops)) out.tabStops = [...(out.tabStops as ParaTab[])].sort((a, b) => a.positionPt - b.positionPt);
  return out;
}

oracleProperty({
  id: 'styles.property-merge',
  owns: [
    'packages/core/src/formats/docx/styles.ts#mergeParaProps',
    'packages/core/src/formats/docx/styles.ts#mergeRunProps',
  ],
  law: {
    statement:
      'Merging an override onto a base keeps every base property, replaces it with each defined override property, ignores undefined override keys, merges borders per side, numPr per field and tabStops by position (override wins), and never mutates either input.',
    authority: 'ECMA-376 §17.7.2 (style hierarchy: later layers override earlier ones property by property) & core/src/formats/docx/styles.ts#mergeParaProps',
    limits: 'Scalar paragraph/run properties, single-line/double/none border edges, up to four tab stops at five positions.',
  },
  histories: {
    arbitrary: arbMergeHistory,
    runs: 120,
    fixedSeeds: [3, 2025],
  },
  model(plan) {
    return {
      para: canonical(referenceParaMerge(plan.baseP, plan.overP)),
      run: definedOnly({ ...definedOnly(plan.baseR), ...definedOnly(plan.overR ?? {}) }),
    };
  },
  driver(plan, observe) {
    const baseP = structuredClone(plan.baseP);
    const overP = structuredClone(plan.overP);
    const baseR = structuredClone(plan.baseR);
    const overR = structuredClone(plan.overR);
    try {
      observe('para', canonical(mergeParaProps(plan.baseP, plan.overP)));
      observe('run', definedOnly(mergeRunProps(plan.baseR, plan.overR)));
    } catch (error) {
      observe('error', describeThrow(error));
    }
    observe('inputsUnchanged', {
      baseP: plan.baseP,
      overP: plan.overP,
      baseR: plan.baseR,
      overR: plan.overR,
    });
    observe('inputsBefore', { baseP, overP, baseR, overR });
  },
  check(_plan, observations, expected) {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    return (
      differs('error', 'merging never throws', byCp.get('error'), undefined) ??
      differs('para', 'paragraph property merge', byCp.get('para'), expected.para) ??
      differs('run', 'run property merge', byCp.get('run'), expected.run) ??
      differs('inputsUnchanged', 'merge does not mutate its inputs', byCp.get('inputsUnchanged'), byCp.get('inputsBefore')) ??
      pass
    );
  },
});
